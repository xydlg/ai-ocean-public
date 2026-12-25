import {observedWindowsSql,planEndMsSql,planStartMsSql,usesSavedAdProbe} from './activity-windows.mjs';
import {transaction} from '../runtime/store.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;
const timestamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
const pageSize = 50;
const planColumns = `sequence, config, (SELECT company FROM workspace_owner WHERE id=1) AS company,
  coalesce(json_extract(config,'$.autoCollect'),1)=1 AND
    EXISTS(SELECT 1 FROM plan_capture_jobs WHERE plan_id=delivery_plans.id) AS auto_collect`;

function planView(row) {
  return {revision:1,...JSON.parse(row.config),company:row.company,autoCollect:!!row.auto_collect};
}

function storedPlan(db,id) {
  if (typeof id !== 'string' || !uuid.test(id)) return null;
  const row = db.prepare('SELECT '+planColumns+' FROM delivery_plans WHERE id=?').get(id.toLowerCase());
  return row ? planView(row) : null;
}

export function getPlan(db,id) {
  const plan=storedPlan(db,id);
  return plan?.deletedAt!=null?null:plan;
}

function field(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw new Error(name + '须为 1 至 80 个字符');
  }
  return value.trim();
}

function parsePlanTime(value, name) {
  const match = typeof value === 'string' && timestamp.exec(value);
  const day = match && Date.parse(match[1] + 'T00:00:00Z');
  const instant = match && Date.parse(value);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1] || !Number.isFinite(instant)) {
    throw new Error('请填写有效的' + name + '（含日期和时区）');
  }
  const utcYear=new Date(instant).getUTCFullYear();
  if (utcYear<0 || utcYear>9999) throw new Error(name+'换算为 UTC 后年份须在 0000 至 9999 之间');
  return instant;
}

// SQLite accepts inline offsets through ±14:59. Older imported ISO values can
// use a wider offset and have no account slot. Read the NULL timestamp keys
// from the two indexes and validate these old windows with the plan parser.
const wideOffsetQueries=new WeakMap();
export function wideOffsetPlans(db) {
  let rows=wideOffsetQueries.get(db);
  if (!rows) {
    const missing=time=>`SELECT id,sequence,config FROM delivery_plans WHERE json_extract(config,'$.deletedAt') IS NULL AND ${time} IS NULL`;
    rows=db.prepare(missing(planStartMsSql)+' UNION ALL '+missing(planEndMsSql)+` AND ${planStartMsSql} IS NOT NULL`);
    wideOffsetQueries.set(db,rows);
  }
  const highOffset=/[+-](?:1[5-9]|2[0-3]):[0-5]\d$/u;
  const windows=[];
  for (const row of rows.iterate()) {
    const plan=JSON.parse(row.config);
    if (!Array.isArray(plan?.accountIds) || typeof plan.startsAt!=='string' || typeof plan.endsAt!=='string' ||
        !(highOffset.test(plan.startsAt) || highOffset.test(plan.endsAt))) continue;
    let start,end;
    try {start=parsePlanTime(plan.startsAt,'开始时间');end=parsePlanTime(plan.endsAt,'结束时间');}
    catch {continue;} // A malformed historical window supplies no usable schedule.
    const accounts=plan.accountIds.filter(a=>typeof a==='string' && /^\d{1,64}$/u.test(a));
    if (end>start && accounts.length) windows.push({id:row.id,sequence:row.sequence,start,end,accounts});
  }
  return windows;
}

function normalizedPlan(data) {
  if (typeof data.id !== 'string' || !uuid.test(data.id)) throw new Error('场次编号格式无效');
  const id = data.id.toLowerCase();
  const anchor = field(data.anchor, '主播');
  const douyinId = field(data.douyinId, '抖音号');
  const {accountIds} = data;
  if (!Array.isArray(accountIds) || accountIds.length < 1 || accountIds.length > 100 ||
      !accountIds.every(account => typeof account === 'string' && /^\d{1,64}$/u.test(account))) {
    throw new Error('请填写 1 至 100 个投放户，每个户号为 1 至 64 位数字');
  }
  if (new Set(accountIds).size !== accountIds.length) throw new Error('同一场直播的投放户不能重复');
  const start = parsePlanTime(data.startsAt, '开始时间');
  const end = parsePlanTime(data.endsAt, '结束时间');
  if (end <= start) throw new Error('结束时间须晚于开始时间');
  const plan = {id, anchor, douyinId, accountIds, startsAt:new Date(start).toISOString(), endsAt:new Date(end).toISOString()};
  if (data.autoCollect!==undefined && typeof data.autoCollect!=='boolean') throw new Error('自动采集设置须为布尔值');
  if (data.capturePolicy!==undefined) {
    if (!usesSavedAdProbe(data.capturePolicy) || data.autoCollect===false) throw new Error('自动采集策略无效');
    plan.capturePolicy=data.capturePolicy;
  }
  return plan;
}

function workspaceCompany(db,data) {
  const company=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company ?? null;
  if (Object.hasOwn(data,'company') && data.company!==company) throw Object.assign(new Error('排期公司与工作区不一致'),{status:403});
  return company;
}

function sameSettings(existing,plan) {
  return Object.keys(plan).every(key=>JSON.stringify(existing[key])===JSON.stringify(plan[key]));
}

export function savePlan(db, data, now=Date.now()) {
  const plan=normalizedPlan(data);
  const {id,accountIds}=plan;
  return transaction(db,()=>{
    const company=workspaceCompany(db,data);
    const existing=storedPlan(db,id);
    if (existing) {
      if (existing.deletedAt!=null) throw conflict('该场次配置已删除，请使用新的场次编号');
      if (!sameSettings(existing,plan) || existing.capturePolicy!==plan.capturePolicy ||
          (data.autoCollect!==undefined && data.autoCollect!==existing.autoCollect)) {
        throw Object.assign(new Error('该场次编号已保存其他配置'),{status:409});
      }
      return existing;
    }
    if (usesSavedAdProbe(plan.capturePolicy)) plan.captureFrom=now;
    db.prepare('INSERT INTO delivery_plans(id,config) VALUES (?,?)').run(id,JSON.stringify(plan));
    const autoCollect=data.autoCollect ?? true;
    if (autoCollect) {
      const add=db.prepare('INSERT INTO plan_capture_jobs(plan_id,account_id,next_at,ends_at) VALUES (?,?,?,?)');
      for (const account of accountIds) add.run(id,account,plan.captureFrom ?? Date.parse(plan.startsAt),Date.parse(plan.endsAt));
    }
    return {...plan,revision:1,company,autoCollect};
  });
}

const conflict=message=>Object.assign(new Error(message),{status:409});

// A closing batch freezes plan membership even after a particular member has ended.
function checkOpenClose(db,id) {
  if (db.prepare(`SELECT 1 FROM plan_closes WHERE plan_id=? AND finished_at IS NULL
      UNION ALL SELECT 1 FROM plan_shutdowns WHERE plan_id=? AND finished_at IS NULL LIMIT 1`).get(id,id)) {
    throw conflict('本排期尚有进行中的交接或关停批次，请核实原批次后再编辑或删除');
  }
}

// Keep the plan entry point for reconciling the original key after a show has ended.
function checkPendingAccounts(db,id,retained) {
  const pending=db.prepare(`SELECT json_extract(s.config,'$.accountId') AS account FROM shows s JOIN operations o ON o.sid=s.id
    WHERE json_extract(s.config,'$.planId')=:plan AND o.status IN ('queued','running','uncertain')
      AND json_extract(s.config,'$.accountId') NOT IN (SELECT value FROM json_each(:kept))
    UNION ALL SELECT account_id FROM managed_actions WHERE plan_id=:plan
      AND (status IN ('queued','running','uncertain') OR cancel_book=1 OR delivery_us IS NOT NULL)
      AND account_id NOT IN (SELECT value FROM json_each(:kept))
    UNION ALL SELECT s.config->>'$.accountId' FROM shows s JOIN managed_ledger_revocations q ON s.id=q.sid
      WHERE s.config->>'$.planId'=:plan AND s.config->>'$.accountId' NOT IN (SELECT value FROM json_each(:kept)) LIMIT 1`).get({plan:id,kept:JSON.stringify(retained)});
  if (pending) throw conflict('投放户 '+pending.account+' 仍有未决原指令，请先在本场核对，再移除该户或删除排期');
}

function checkReaders(db,existing,plan) {
  checkOpenClose(db,plan.id);
  const readers=db.prepare(`SELECT created,json_extract(config,'$.accountId') AS account,
    json_extract(config,'$.planAiMember') AS plan_ai FROM shows
    WHERE json_extract(config,'$.planId')=? AND status IN ('running','ending','closing')`).all(plan.id);
  if (existing.accountIds.some(id=>!plan.accountIds.includes(id))) checkPendingAccounts(db,plan.id,plan.accountIds);
  const changedAccounts=existing.accountIds.length!==plan.accountIds.length || existing.accountIds.some(id=>!plan.accountIds.includes(id));
  if (readers.some(live=>existing.endsAt!==plan.endsAt || (existing.startsAt!==plan.startsAt && Date.parse(plan.startsAt)>live.created) ||
      plan.anchor!==existing.anchor || !plan.accountIds.includes(live.account) ||
      (live.plan_ai && (changedAccounts || plan.douyinId!==existing.douyinId ||
        existing.startsAt!==plan.startsAt)))) {
    throw conflict('请先结束本场关联的监控，再更改监控使用的主播、户号或时间范围');
  }
  const daily=db.prepare('SELECT 1 FROM plan_daily WHERE plan_id=? AND enabled=1').get(plan.id);
  if (daily && (Date.parse(plan.endsAt)>Date.parse(existing.endsAt) || plan.accountIds.length!==1 ||
      plan.accountIds[0]!==existing.accountIds[0])) {
    throw conflict('请先暂停本场的账户日报，再更换投放户或延长结束时间');
  }
}

function updateCaptureJobs(db,existing,plan,now) {
  const {id,accountIds}=plan;
  const start=Date.parse(plan.startsAt), end=Date.parse(plan.endsAt);
  const ids=JSON.stringify(accountIds);
  const from=existing.captureFrom ?? start;
  // The collector holds its original recipient and deadline until it commits.
  const reading=db.prepare(`SELECT account_id FROM plan_capture_jobs WHERE plan_id=? AND status='reading' AND next_at IS NOT NULL
    AND (ends_at<>? OR account_id NOT IN (SELECT value FROM json_each(?)) OR ?) LIMIT 1`)
    .get(id,end,ids,Number(existing.startsAt!==plan.startsAt));
  if (reading) throw conflict('正在采样，请在本轮读取结束后保存排期调整');

  // A reattached account can still have receipts from before a window edit.
  // The stored daily deltas have no raw point series for recalculating a truncated interval.
  const rangeChanged=existing.startsAt!==plan.startsAt || existing.endsAt!==plan.endsAt;
  const checkedIds=rangeChanged?ids:JSON.stringify(accountIds.filter(account=>!existing.accountIds.includes(account)));
  const outside=db.prepare(`SELECT 1 FROM plan_capture_day_metrics WHERE plan_id=?
    AND account_id IN (SELECT value FROM json_each(?)) AND (measured_from<? OR latest_at>=?) LIMIT 1`).get(id,checkedIds,from,end);
  const snapshotOutside=db.prepare(`SELECT 1 FROM plan_capture_jobs WHERE plan_id=?
    AND account_id IN (SELECT value FROM json_each(?))
    AND (json_extract(summary,'$.readAt')<? OR json_extract(summary,'$.readAt')>=?) LIMIT 1`).get(id,checkedIds,from,end);
  if (outside || snapshotOutside) {
    throw conflict('调整后的起止时间需包含保留投放户的已有采样记录');
  }

  // Keep completed receipts and their foreign keys, but unschedule removed accounts immediately.
  db.prepare(`UPDATE plan_capture_jobs SET next_at=NULL WHERE plan_id=? AND next_at IS NOT NULL
    AND account_id NOT IN (SELECT value FROM json_each(?))`).run(id,ids);
  db.prepare(`DELETE FROM plan_capture_jobs WHERE plan_id=? AND attempted_at IS NULL
    AND account_id NOT IN (SELECT value FROM json_each(?))`).run(id,ids);
  const schedule=db.prepare(`INSERT INTO plan_capture_jobs(plan_id,account_id,next_at,ends_at) VALUES (?,?,?,?)
    ON CONFLICT(plan_id,account_id) DO UPDATE SET ends_at=excluded.ends_at,
      next_at=CASE WHEN status='forbidden' THEN NULL WHEN attempted_at IS NULL THEN excluded.next_at
        ELSE max(excluded.next_at,coalesce(next_at,excluded.next_at)) END`);
  for (const account of accountIds) schedule.run(id,account,usesSavedAdProbe(existing.capturePolicy)?now:start,end);
}

export function updatePlan(db,id,data,now=Date.now()) {
  if (data.id!==undefined && (typeof data.id!=='string' || data.id.toLowerCase()!==id.toLowerCase())) {
    throw new Error('场次编号与编辑目标不一致');
  }
  const plan=normalizedPlan({...data,id});
  if (!Number.isSafeInteger(data.revision) || data.revision<1) throw new Error('缺少有效的场次版本，请重新打开编辑');
  return transaction(db,()=>{
    const company=workspaceCompany(db,data);
    const existing=getPlan(db,plan.id);
    if (!existing) throw Object.assign(new Error('直播场次不存在'),{status:404});
    if (data.autoCollect!==undefined && data.autoCollect!==existing.autoCollect) throw conflict('编辑场次时须保留原自动采集设置');
    if (data.capturePolicy!==undefined && data.capturePolicy!==existing.capturePolicy) throw conflict('编辑场次时须保留原采集策略');
    if (sameSettings(existing,plan)) return existing;
    if (data.revision!==existing.revision) throw conflict('场次已被更新，请重新打开编辑后保存');
    checkReaders(db,existing,plan);
    if (existing.autoCollect && (existing.startsAt!==plan.startsAt || existing.endsAt!==plan.endsAt ||
        JSON.stringify(existing.accountIds)!==JSON.stringify(plan.accountIds))) updateCaptureJobs(db,existing,plan,now);
    const revision=existing.revision+1;
    // Preserve unknown fields on older records as well as the plan's pagination sequence.
    const fields={...plan,revision};
    db.prepare('UPDATE delivery_plans SET config=json_patch(config,?) WHERE id=?').run(JSON.stringify(fields),plan.id);
    return {...existing,...fields,company};
  });
}

export function deletePlan(db,id,data) {
  if (typeof id!=='string' || !uuid.test(id)) throw new Error('场次编号格式无效');
  if (!Number.isSafeInteger(data.revision) || data.revision<1) throw new Error('缺少有效的场次版本，请重新核对后删除');
  return transaction(db,()=>{
    workspaceCompany(db,data);
    const plan=storedPlan(db,id);
    if (!plan) throw Object.assign(new Error('直播场次不存在'),{status:404});
    if (plan.revision!==data.revision) throw conflict('场次已被更新，请重新核对后删除');
    if (plan.deletedAt!=null) return;
    checkOpenClose(db,plan.id);
    checkPendingAccounts(db,plan.id,[]);
    if (db.prepare(`SELECT 1 FROM shows s JOIN ai_reviews r ON r.sid=s.id WHERE json_extract(s.config,'$.planId')=?
      AND json_extract(s.config,'$.planAiMember')=1 AND r.status IN ('armed','pending','running') LIMIT 1`).get(plan.id)) {
      throw conflict('本场仍有可撤回的复盘预约，请先在本场撤回，或等复盘完成后再删除排期');
    }
    const monitoring=db.prepare(`SELECT 1 FROM shows WHERE json_extract(config,'$.planId')=?
      AND status IN ('running','ending','closing')`).get(plan.id);
    if (monitoring) throw conflict('请先结束本场关联的监控，再删除场次配置');
    // Keep the final editable revision so a retry can confirm the same deletion.
    db.prepare("UPDATE delivery_plans SET config=json_set(config,'$.deletedAt',?) WHERE id=?").run(Date.now(),plan.id);
    db.prepare(`UPDATE plan_capture_jobs SET next_at=NULL,
      status=CASE WHEN status='reading' THEN coalesce(json_extract(summary,'$.status'),'cancelled') ELSE status END
      WHERE plan_id=? AND next_at IS NOT NULL`).run(plan.id);
    db.prepare(`UPDATE plan_daily SET enabled=0,snapshot=json_set(snapshot,'$.status','paused')
      WHERE plan_id=? AND enabled=1`).run(plan.id);
  });
}

const overviewQueries=new WeakMap();
export function listPlans(db,before,{overviewAt}={}) {
  if (overviewAt!==undefined) {
    const wide=wideOffsetPlans(db).filter(w=>w.end>overviewAt)
      .sort((a,b)=>Number(a.start>overviewAt)-Number(b.start>overviewAt) || a.start-b.start || a.sequence-b.sequence)
      .slice(0,pageSize).map(w=>[w.id,w.start]);
    if (!overviewQueries.has(db)) overviewQueries.set(db,db.prepare(`WITH observed AS (${observedWindowsSql}),
      live AS (SELECT id FROM delivery_plans p INDEXED BY delivery_plans_end_ms WHERE json_extract(config,'$.deletedAt') IS NULL
        AND ${planEndMsSql}>:now AND ${planStartMsSql}<=:now AND EXISTS (SELECT 1 FROM plan_account_slots s WHERE s.plan_id=p.id)
        ORDER BY ${planStartMsSql},sequence LIMIT :limit),
      collecting AS (SELECT DISTINCT w.plan_id AS id FROM observed w JOIN delivery_plans p ON p.id=w.plan_id
        JOIN plan_capture_jobs j USING(plan_id,account_id) LEFT JOIN plan_capture_revocations g USING(account_id)
        WHERE w.starts_at<=:now AND w.ends_at>:now AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1
          AND j.auth_state IS NULL AND j.status<>'forbidden' AND j.auth_generation=coalesce(g.generation,0)
        ORDER BY ${planStartMsSql},p.sequence LIMIT :limit),
      upcoming AS (SELECT p.id FROM delivery_plans p WHERE json_extract(config,'$.deletedAt') IS NULL AND ${planStartMsSql}>:now
        AND EXISTS (SELECT 1 FROM plan_account_slots s WHERE s.plan_id=p.id) ORDER BY ${planStartMsSql},p.sequence LIMIT :limit),
      ranked(id,priority,wide_start) AS (SELECT id,0,NULL FROM live UNION ALL SELECT id,0,NULL FROM collecting
        UNION ALL SELECT id,1,NULL FROM upcoming UNION ALL SELECT value->>0,(value->>1)>:now,value->>1 FROM json_each(:wide)),
      wanted AS (SELECT id,min(priority) AS priority,max(wide_start) AS wide_start FROM ranked GROUP BY id)
      SELECT ${planColumns} FROM wanted JOIN delivery_plans USING(id) WHERE json_extract(config,'$.deletedAt') IS NULL
      ORDER BY priority,coalesce(wide_start,${planStartMsSql}),sequence LIMIT :limit`));
    const rows=overviewQueries.get(db).all({now:overviewAt,limit:pageSize,wide:JSON.stringify(wide)});
    return {plans:rows.map(planView),nextBefore:null};
  }
  if (before !== null && (!/^[1-9]\d*$/u.test(before) || !Number.isSafeInteger(Number(before)))) {
    throw new Error('场次分页位置无效');
  }
  const visible="SELECT "+planColumns+" FROM delivery_plans WHERE json_extract(config,'$.deletedAt') IS NULL";
  const rows = before === null
    ? db.prepare(visible+' ORDER BY sequence DESC LIMIT ?').all(pageSize + 1)
    : db.prepare(visible+' AND sequence < ? ORDER BY sequence DESC LIMIT ?')
        .all(Number(before), pageSize + 1);
  const plans = rows.slice(0, pageSize).map(planView);
  return {plans, nextBefore:rows.length > pageSize ? rows[pageSize - 1].sequence : null};
}
