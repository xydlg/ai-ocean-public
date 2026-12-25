import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {transaction} from '../runtime/store.mjs';
import {normalizedCard} from './operator-guidance.mjs';
import {sampleInScope} from './live-activity.mjs';

const showTables = ['samples','ai_reviews','conversation','operations'];
const planTables = ['plan_daily','plan_unit_counts','plan_unit_inventory'];
const archiveTables=['live_plan_ai','plan_policy_versions','plan_closes','plan_close_members','plan_handoff_pending_archive','plan_close_alert_reads',
  'operation_events','decision_feedback','action_review_jobs','action_reviews','action_review_ranges','action_review_grants','action_review_scope_ends',
  'plan_shutdowns','plan_shutdown_members','managed_action_proposals','managed_actions','managed_action_events',
  'managed_review_jobs','managed_reviews','managed_review_ranges'];

function privateSource(path) {
  const stat=lstatSync(path);
  if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid() || (stat.mode & 0o077)) {
    throw new Error('旧看板数据库需为当前用户独占的普通文件');
  }
  return new DatabaseSync(path,{readOnly:true});
}

function assertInactive(source,tables) {
  const unfinished = [
    ['shows',"status NOT IN ('stopped','closed')"],
    ['operations',"status IN ('queued','running','uncertain')"],
    ['samples',"analysis IN ('pending','running') OR packet IS NOT NULL"],
    ['plan_daily','enabled=1'],
    ['conversation',"status='pending'"],
    ['ai_reviews',"status IN ('armed','pending','running')"],
    ['plan_closes','finished_at IS NULL'],
    ['plan_shutdowns','finished_at IS NULL'],
    ['managed_ledger_revocations','1'],
    ['managed_actions',"status IN ('queued','running','uncertain') OR cancel_book=1 OR delivery_us IS NOT NULL"],

  ];
  for (const [table,where] of unfinished) {
    if (tables.has(table) && source.prepare('SELECT 1 FROM '+table+' WHERE '+where+' LIMIT 1').get()) {
      throw new Error('旧看板存在未结束场次或待处理任务，请先在原看板核实');
    }
  }
}

// Only a retained local decision can import a card. The source's frozen round
// context identifies its goal even if the operator changed the goal later.
function guidanceArchive(source,target,tables) {
  if (!['operator_guidance_versions','business_round_contexts','live_plan_ai'].every(table=>tables.has(table))) return null;
  const original=source.prepare(`SELECT g.card,g.goal,g.recorded_at,
      (SELECT c.goal FROM business_round_contexts c WHERE c.sid=:sid AND c.rev=:rev AND c.known_at<=:at
        AND :account IN (SELECT value FROM json_each(c.plan,'$.accountIds'))
        ORDER BY c.known_at DESC,c.plan_rev DESC LIMIT 1) AS originalGoal
    FROM operator_guidance_versions g JOIN live_plan_ai a ON a.plan_id=g.plan_id AND a.generation>=g.version
    WHERE g.plan_id=:plan AND g.account_id=:account AND g.version=:version LIMIT 2`);
  const insert=target.prepare(`INSERT INTO operator_guidance_versions(plan_id,account_id,version,recorded_at,goal,card)
    VALUES(?,?,?,?,?,?) ON CONFLICT(plan_id,account_id,version) DO NOTHING`);
  return (scope,round,version)=>{
    const {planId,accountId,sessionId}=scope;
    if (!Number.isSafeInteger(version) || version<1 || !sampleInScope(JSON.parse(round.summary),scope)) return false;
    const matches=original.all({plan:planId,account:accountId,sid:sessionId,rev:round.rev,version,at:round.at});
    if (matches.length!==1) return false;
    const [row]=matches;
    if (!row.card || row.goal!==row.originalGoal || row.recorded_at>round.at) return false;
    let card;
    try {card=normalizedCard(JSON.parse(row.card));} catch {return false;}
    insert.run(planId,accountId,version,row.recorded_at,row.goal,JSON.stringify(card));
    return true;
  };
}

function importRows(source,target,company,owners) {
  const tables = new Set(source.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>r.name));
  if (!tables.has('shows')) throw new Error('无法核对旧看板场次结构');
  assertInactive(source,tables);
  if (source.prepare('PRAGMA foreign_key_check').get()) throw new Error('旧看板存在缺失的关联记录');
  if (target.prepare('SELECT 1 FROM shows UNION ALL SELECT 1 FROM delivery_plans LIMIT 1').get()) {
    throw new Error('公司数据目录已有业务记录，无法安全导入旧看板');
  }
  const priorOwner=tables.has('workspace_owner') && source.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  if (priorOwner && priorOwner!==company) return {plans:0,shows:0};
  const mapped = new Map();
  for (const table of ['delivery_plans','shows',...planTables,...showTables,...archiveTables]) {
    if (!tables.has(table)) continue;
    const known = new Set(target.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name));
    const columns=source.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name);
    if (!columns.length || columns.some(c=>!known.has(c))) throw new Error('旧表 '+table+' 含未识别的字段');
    // Archived review cutoffs refer to the original SQLite sample sequence.
    if (table==='samples') columns.unshift('rowid');
    const insert=target.prepare('INSERT INTO '+table+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
    mapped.set(table,row=>insert.run(...columns.map(c=>row[c])));
  }
  const forAccount = ids=>Array.isArray(ids) && ids.length && ids.every(id=>owners.get(id)===company);
  // An immutable policy may include locks from an account removed after the session.
  // Never redact it (its digest would change) or accidentally make an older policy current.
  function localDocument(value,planId=null,accountId=null) {
    // Older snapshots can contain nested grants, per-account quotas and platform evidence.
    const pending=[value];
    while (pending.length) {
      const item=pending.pop();
      if (!item || typeof item!=='object') continue;
      for (const [field,v] of Object.entries(item)) {
        if (v==null) continue;
        if (field==='company' && v!==company) return false;
        if (planId && ['planId','plan_id'].includes(field) && v!==planId) return false;
        if (['accountId','advertiserId','account_id','advertiser_id'].includes(field) && (owners.get(v)!==company || accountId && v!==accountId)) return false;
        if (['accountIds','advertiserIds'].includes(field) && (!Array.isArray(v) || v.some(id=>owners.get(id)!==company || accountId && id!==accountId))) return false;
        if (typeof v==='object') pending.push(v);
      }
    }
    return true;
  }
  const localPolicy=policy=>policy==null || typeof policy==='object' && !Array.isArray(policy) &&
    ['lockedProjects','extraGrants'].every(key=>!Object.hasOwn(policy,key) ||
      Array.isArray(policy[key]) && policy[key].every(row=>owners.get(row?.accountId)===company)) &&
    (!Object.hasOwn(policy,'budgetAllocation') || Array.isArray(policy.budgetAllocation?.accounts) &&
      policy.budgetAllocation.accounts.every(row=>owners.get(row?.accountId)===company)) && localDocument(policy);
  const sharedRound=tables.has('plan_frame_uses') && source.prepare('SELECT 1 FROM plan_frame_uses WHERE round_id=?');
  const sharedSession=sharedRound && source.prepare('SELECT 1 FROM samples s JOIN plan_frame_uses u ON u.round_id=s.id WHERE s.sid=? LIMIT 1');
  const sharedNote='原轮包含获准共享的整场摘要，跨公司库导入时仅保留本户事实。';
  const latestPolicy=tables.has('plan_policy_versions') && source.prepare('SELECT policy FROM plan_policy_versions WHERE plan_id=? ORDER BY generation DESC LIMIT 1');
  const plans = new Map();
  const stats = {plans:0,shows:0};
  if (tables.has('delivery_plans')) for (const row of source.prepare('SELECT * FROM delivery_plans ORDER BY sequence').iterate()) {
    const plan=JSON.parse(row.config);
    const current=latestPolicy && latestPolicy.get(row.id);
    if (!localDocument(plan) || !forAccount(plan.accountIds) || current && !localPolicy(JSON.parse(current.policy))) continue;
    if (plan.id!==row.id) throw new Error('旧排期编号不一致');
    plans.set(row.id,new Set(plan.accountIds));
    mapped.get('delivery_plans')(row);
    stats.plans++;
  }
  const pastMember=source.prepare(`SELECT 1 FROM shows WHERE json_extract(config,'$.planId')=:plan AND json_extract(config,'$.accountId')=:account
    ${tables.has('plan_capture_jobs')?'UNION ALL SELECT 1 FROM plan_capture_jobs WHERE plan_id=:plan AND account_id=:account':''} LIMIT 1`);
  for (const table of planTables) {
    if (!tables.has(table)) continue;
    const rows=source.prepare('SELECT * FROM '+table+' WHERE plan_id=? ORDER BY rowid');
    for (const [planId,accounts] of plans) for (const row of rows.iterate(planId)) {
      const id=table==='plan_daily' ? JSON.parse(row.snapshot).accountId : row.account_id;
      // Pausing a daily feed or removing a member leaves its last snapshot and inventory in the old store.
      if (!accounts.has(id) && owners.get(id)!==company) {
        if (typeof id==='string' && pastMember.get({plan:planId,account:id})) continue;
        throw new Error('旧排期附属记录的户号与排期不一致');
      }
      mapped.get(table)(row);
    }
  }
  const related = showTables.filter(table=>tables.has(table)).map(table=>({
    table, rows:source.prepare('SELECT '+(table==='samples'?'rowid,*':'*')+' FROM '+table+' WHERE sid=? ORDER BY rowid'),
  }));
  const roundInShow=target.prepare('SELECT 1 FROM samples WHERE sid=? AND id=?');
  const archiveGuidance=guidanceArchive(source,target,tables);
  for (const row of source.prepare('SELECT * FROM shows ORDER BY rowid').iterate()) {
    const config=JSON.parse(row.config),{accountId,planId,policyV1}=config;
    if (!localDocument(config,planId) || !forAccount([accountId]) || (planId && !plans.has(planId)) || !localPolicy(policyV1)) continue;
    // Ended native records remain in the source. Sharing from their imported copy requires fresh consent.
    if (config.shareHistory || config.sharePlanSummary || policyV1?.sharePlanSummary || policyV1?.extraGrants?.length) {
      config.shareHistory=false;
      if (Object.hasOwn(config,'sharePlanSummary')) config.sharePlanSummary=false;
      if (policyV1) config.policyV1=withoutAdditionalAuthority(policyV1);
      row.config=JSON.stringify(config);
    }
    if (Object.hasOwn(config,'guidanceVersion')) {
      delete config.guidanceVersion;
      row.config=JSON.stringify(config);
    }
    mapped.get('shows')(row);
    const usedSummary=sharedSession && sharedSession.get(row.id);
    for (const {table,rows} of related) {
      for (const child of rows.iterate(row.id)) {
        // Preserve objective receipt facts. Model prose can contain another account's data even when it has no ID.
        if (usedSummary && (table==='ai_reviews' || table==='conversation')) continue;
        if (table==='samples') {
          if (!localDocument(JSON.parse(child.data),planId,accountId) || !localDocument(JSON.parse(child.summary),planId,accountId)) throw new Error('旧采样包含未核实的公司或投放户');
          if (sharedRound && sharedRound.get(child.id)) {
            child.result=null;child.analysis='skipped';child.note=sharedNote;
          } else if (child.result!=null) {
            const model=JSON.parse(child.result);
            if (!localDocument(model,planId,accountId)) {
              child.result=null;child.analysis='skipped';child.note='原判断包含其他公司账户，不随历史导入。';
            } else if (model && Object.hasOwn(model,'operatorGuidanceVersion')) {
              const scope={company,planId,accountId,sessionId:row.id};
              if (config.planAiMember!==true || model.businessFactsVersion!==1 || !Array.isArray(model.decisions) ||
                  typeof model.summary!=='string' || child.analysis!=='done' || child.packet!=null || child.at<row.created ||
                  !archiveGuidance?.(scope,child,model.operatorGuidanceVersion)) {
                // A later newly granted card can reuse an unverified legacy number.
                delete model.operatorGuidanceVersion;child.result=JSON.stringify(model);
              }
            }
          }
        }
        if (table==='operations' && child.round_id && sharedRound && sharedRound.get(child.round_id)) child.note=sharedNote;
        if (child.round_id && !roundInShow.get(row.id,child.round_id)) {
          throw new Error('旧场次关联的采样轮次不一致');
        }
        mapped.get(table)(child);
      }
    }
    stats.shows++;
  }
  // A history import can read an older schema. Follow only keys that passed the
  // company/plan checks above; an identically named account or project is insufficient.
  const readers=new Map();
  function copy(table,field,value,check=()=>{}) {
    if (!tables.has(table)) return;
    const key=table+'.'+field;
    if (!readers.has(key)) readers.set(key,source.prepare(`SELECT * FROM ${table} WHERE ${field}=?`));
    for (const row of readers.get(key).iterate(value)) if (check(row)!==false) mapped.get(table)(row);
  }
  const requireScope=ok=>{if (!ok) throw new Error('旧托管记录与排期、场次或投放户归属不一致');};
  const member=target.prepare("SELECT json_extract(config,'$.accountId') AS account,json_extract(config,'$.planId') AS plan FROM shows WHERE id=?");
  const importedHandoffMember=target.prepare('SELECT snapshot FROM plan_close_members WHERE close_id=? AND account_id=?');
  const memberMatches=(sid,plan,account)=>{
    const origin=typeof sid==='string' && member.get(sid);
    return origin?.account===account && origin.plan===plan;
  };
  for (const id of plans.keys()) {
    copy('live_plan_ai','plan_id',id);
    copy('plan_policy_versions','plan_id',id,row=>localPolicy(JSON.parse(row.policy)));
    const version=target.prepare('SELECT generation,policy FROM plan_policy_versions WHERE plan_id=? ORDER BY generation DESC LIMIT 1').get(id);
    const policy=version && JSON.parse(version.policy);
    if (policy && (policy.sharePlanSummary===true || policy.extraGrants?.length || policy.budgetAllocation)) {
      const authority=target.prepare('SELECT generation,goal FROM live_plan_ai WHERE plan_id=?').get(id);
      const generation=Math.max(version.generation,authority?.generation??0)+1;
      if (!Number.isSafeInteger(generation)) throw new Error('旧策略版本无效');
      const limited=JSON.stringify(withoutAdditionalAuthority(policy));
      target.prepare('INSERT INTO plan_policy_versions VALUES(?,?,?,?,?)').run(id,generation,Date.now(),limited,createHash('sha256').update(limited).digest('hex'));
      target.prepare('INSERT INTO live_plan_ai VALUES(?,?,?) ON CONFLICT(plan_id) DO UPDATE SET generation=excluded.generation')
        .run(id,generation,authority?.goal??'');
    }
    copy('plan_closes','plan_id',id);
    copy('plan_close_alert_reads','plan_id',id);
    if (tables.has('plan_close_members')) for (const c of target.prepare('SELECT id FROM plan_closes WHERE plan_id=? AND finished_at IS NOT NULL').iterate(id)) {
      copy('plan_close_members','close_id',c.id,row=>{
        const m=JSON.parse(row.snapshot),s=row.sid && member.get(row.sid);
        if (owners.get(row.account_id)!==company || !localDocument(m,id,row.account_id) || row.sid && (!s || sharedSession && sharedSession.get(row.sid))) return false;
        requireScope(m.accountId===row.account_id && m.sid===row.sid && (!row.sid || s.account===row.account_id && s.plan===id));
        return [...m.pending??[],...m.reviews??[]].every(p=>memberMatches(p?.sid,id,row.account_id));
      });
      copy('plan_handoff_pending_archive','close_id',c.id,row=>{
        const approved=importedHandoffMember.get(c.id,row.account_id);
        if (!approved) return false;
        const {pendingTruncated,pendingCount}=JSON.parse(approved.snapshot);
        const items=JSON.parse(row.items);
        // A partial copy would make an incomplete list appear complete on an idempotent retry.
        return pendingTruncated===true && Array.isArray(items) && items.length>200 && items.length===pendingCount &&
          localDocument(items,id,row.account_id) && items.every(item=>item?.planId===id &&
            typeof item.operationKey==='string' && item.operationKey.length>0 && memberMatches(item.sid,id,row.account_id));
      });
    }
  }
  importFinishedManaged({source,tables,plans,owners,company,mapped,member,roundInShow,sharedRound,localDocument,requireScope});
  const operation=target.prepare('SELECT sid,pid,round_id FROM operations WHERE id=?');
  // Keeping imported sample rowids preserves evidence order and sealed boundaries.
  // Clip the source's database-wide high-water mark so future target rows cannot enter it.
  const lastSample=target.prepare('SELECT coalesce(max(rowid),0) AS seq FROM samples').get().seq;
  const clip=row=>{if (row.sealed_seq!=null) row.sealed_seq=Math.min(row.sealed_seq,lastSample);};
  const restartReview=row=>{
    clip(row);
    if (row.scan!=null) {row.scan=null;row.next_at??=0;}
  };
  for (const s of target.prepare("SELECT id,json_extract(config,'$.accountId') AS account FROM shows").iterate()) {
    copy('decision_feedback','sid',s.id,row=>{
      requireScope(roundInShow.get(s.id,row.round_id));
      return !(sharedRound && sharedRound.get(row.round_id));
    });
    copy('action_review_scope_ends','sid',s.id,clip);
    copy('action_review_jobs','sid',s.id,row=>{
      const op=operation.get(row.op_id);requireScope(row.account_id===s.account && op?.sid===s.id && op.pid===row.pid);
      restartReview(row);
    });
  }
  if (tables.has('operation_events') || tables.has('action_review_grants')) for (const op of target.prepare('SELECT id,round_id FROM operations').iterate()) {
    copy('operation_events','operation_id',op.id,row=>{if (op.round_id && sharedRound && sharedRound.get(op.round_id)) row.note=null;});
    copy('action_review_grants','op_id',op.id);
  }
  if (tables.has('managed_review_jobs')) for (const a of target.prepare('SELECT id,sid,account_id,project_id FROM managed_actions').iterate()) {
    copy('managed_review_jobs','op_id',a.id,row=>{
      requireScope(row.operation_key==='managed:'+a.id && row.account_id===a.account_id && row.sid===a.sid && row.pid===a.project_id);
      restartReview(row);
    });
  }
  for (const family of ['action','managed']) {
    const jobs=family+'_review_jobs';
    if (!tables.has(jobs)) continue;
    for (const job of target.prepare('SELECT operation_key,sid,rev FROM '+jobs).iterate()) {
      copy(family+'_reviews','operation_key',job.operation_key,row=>requireScope(localDocument(JSON.parse(row.result))));
      copy(family+'_review_ranges','operation_key',job.operation_key,row=>requireScope(row.sid===job.sid && row.rev===job.rev));
    }
  }
  return stats;
}

function withoutAdditionalAuthority(policy) {
  const copy={...policy,sharePlanSummary:false,extraGrants:[]};
  delete copy.budgetAllocation;
  return copy;
}

// Only completed, scope-checked receipts cross the pre-split import boundary. No permits, unconfirmed
// proposals, creation drafts, business archives or model sharing frames are restored in the destination.
function importFinishedManaged({source,tables,plans,owners,company,mapped,member,roundInShow,sharedRound,localDocument,requireScope}) {
  const scoped=(row,plan,account,...fields)=>fields.every(k=>row[k]==null || localDocument(JSON.parse(row[k]),plan,account));
  const shutdowns=tables.has('plan_shutdowns') && source.prepare('SELECT * FROM plan_shutdowns WHERE plan_id=? AND finished_at IS NOT NULL');
  const shutdownMembers=tables.has('plan_shutdown_members') && source.prepare('SELECT * FROM plan_shutdown_members WHERE close_id=? ORDER BY rowid');
  const ops=tables.has('managed_actions') && source.prepare('SELECT * FROM managed_actions WHERE plan_id=? ORDER BY rowid');
  const proposals=tables.has('managed_action_proposals') && source.prepare('SELECT * FROM managed_action_proposals WHERE id=?');
  const events=tables.has('managed_action_events') && source.prepare('SELECT * FROM managed_action_events WHERE action_id=? ORDER BY sequence');
  for (const plan of plans.keys()) {
    if (shutdowns && shutdownMembers) for (const batch of shutdowns.iterate(plan)) {
      if (!scoped(batch,plan,null,'payload')) continue;
      const members=shutdownMembers.all(batch.id),intent=JSON.parse(batch.payload)?.members;
      if (!Array.isArray(intent) || !members.length || members.length>100 || members.length!==intent.length ||
          new Set(intent.map(m=>m.accountId)).size!==members.length) continue;
      if (members.some(row=>{
        const s=row.sid && member.get(row.sid),claimed=intent.find(m=>m.accountId===row.account_id);
        return !claimed || claimed.intent!==row.intent || row.done_at==null || owners.get(row.account_id)!==company ||
          row.sid && (!s || s.plan!==plan || s.account!==row.account_id) || !scoped(row,plan,row.account_id,'snapshot','proof');
      })) continue;
      mapped.get('plan_shutdowns')(batch);
      for (const row of members) mapped.get('plan_shutdown_members')(row);
    }
    if (ops && proposals) for (const row of ops.iterate(plan)) {
      if (!['verified','unchanged','skipped','cancelled'].includes(row.status)) throw new Error('旧库仍有未决托管动作');
      const s=member.get(row.sid),p=proposals.get(row.proposal_id);
      if (!s || owners.get(row.account_id)!==company || !scoped(row,plan,row.account_id,'book','hold','observed')) continue;
      requireScope(s.account===row.account_id && s.plan===plan && p && p.plan_id===plan && p.sid===row.sid &&
        p.account_id===row.account_id && p.project_id===row.project_id && p.kind===row.kind && p.direction===row.direction &&
        roundInShow.get(row.sid,p.round_id));
      if (!scoped(p,plan,row.account_id,'action','evidence') || sharedRound && sharedRound.get(p.round_id)) continue;
      mapped.get('managed_action_proposals')(p);
      // Prohibit new dispatch and ledger cleanup from the imported copy.
      mapped.get('managed_actions')({...row,revoked:1,recovery:0,owner:null,lease_until:null,delivery_us:null,cancel_book:0});
      if (events) for (const event of events.iterate(row.id)) mapped.get('managed_action_events')(event);
    }
  }
}

// Called only with an opened, company-specific dashboard and the separate pre-split directory.
export function importCompanyHistory(target,{sourceDirectory,company,owners}) {
  if (!['orgalpha','orgbravo'].includes(company) || !(owners instanceof Map)) throw new Error('缺少公司与账户归属');
  const ownerCompany=target.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  if (ownerCompany && ownerCompany!==company) throw new Error('公司历史目录归属不一致');
  if (target.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='company_history_import'").get()) {
    const done=target.prepare('SELECT company,plans,shows FROM company_history_import').get();
    if (done?.company!==company) throw new Error('公司历史目录归属不一致');
    return {plans:done.plans,shows:done.shows};
  }
  const path=join(sourceDirectory,'dashboard.sqlite3');
  if (!existsSync(path)) return {plans:0,shows:0};
  const dir=lstatSync(sourceDirectory);
  if (!dir.isDirectory() || dir.uid!==process.getuid() || (dir.mode & 0o077)) throw new Error('旧看板目录需为当前用户独占的目录');
  const destination=target.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get().file;
  if (realpathSync(path)===realpathSync(destination)) throw new Error('原看板与公司看板必须使用不同的数据目录');
  const owner=privateSource(join(sourceDirectory,'worker-owner.sqlite3'));
  let source;
  try {
    // Shared read lock on the original scheduler guard refuses an active worker
    // and prevents another one from starting while the snapshot is imported.
    owner.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    source=privateSource(path);
    source.exec('PRAGMA query_only=ON; BEGIN');
    if (source.prepare('PRAGMA application_id').get().application_id!==1095320644) throw new Error('原库不属于 AI-Ocean');
    return transaction(target,()=>{
      const result=importRows(source,target,company,owners);
      target.prepare('INSERT INTO workspace_owner(id,company) VALUES(1,?) ON CONFLICT(id) DO NOTHING').run(company);
      target.exec('CREATE TABLE company_history_import (company TEXT PRIMARY KEY, plans INTEGER NOT NULL, shows INTEGER NOT NULL) STRICT');
      target.prepare('INSERT INTO company_history_import VALUES (?,?,?)').run(company,result.plans,result.shows);
      return result;
    });
  } catch(error) {
    if ((error.errcode & 255)===5) throw new Error('旧看板正在运行，请先交接并关闭旧进程');
    throw error;
  } finally {
    source?.close();
    owner.close();
  }
}
