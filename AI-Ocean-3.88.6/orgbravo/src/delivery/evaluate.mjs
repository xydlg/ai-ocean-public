import { createHash } from 'node:crypto';
import { applyShadowAction } from './shadow.mjs';
import { transaction } from '../runtime/transaction.mjs';

export const policySchema = `
  CREATE TABLE IF NOT EXISTS policy_bindings (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, plan_key TEXT NOT NULL,
    ref_entity_id TEXT NOT NULL, policy_version TEXT NOT NULL, stop_loss_fen INTEGER NOT NULL,
    max_age_ms INTEGER NOT NULL, checkpoint TEXT,
    PRIMARY KEY(session_id,account_id,edition,plan_key),
    FOREIGN KEY(session_id,account_id,edition,plan_key) REFERENCES shadow_plans
  ) STRICT;
  CREATE TABLE IF NOT EXISTS policy_decisions (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, plan_key TEXT NOT NULL,
    sample_key TEXT NOT NULL, result TEXT NOT NULL,
    PRIMARY KEY(session_id,account_id,edition,plan_key,sample_key),
    FOREIGN KEY(session_id,account_id,edition,plan_key) REFERENCES policy_bindings,
    FOREIGN KEY(session_id,account_id,edition,sample_key) REFERENCES observations
  ) STRICT;
  CREATE TABLE IF NOT EXISTS policy_request_keys (
    session_id TEXT NOT NULL, request_key TEXT NOT NULL,
    account_id TEXT NOT NULL, edition TEXT NOT NULL, plan_key TEXT NOT NULL, sample_key TEXT NOT NULL,
    PRIMARY KEY(session_id,request_key),
    FOREIGN KEY(session_id,account_id,edition,plan_key,sample_key) REFERENCES policy_decisions
  ) STRICT;
`;

const target = 'session_id=? AND account_id=? AND edition=? AND plan_key=?';
const positive = n => Number.isSafeInteger(n) && n > 0;
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
function text(v) {
  if (typeof v !== 'string' || !v.trim() || v.length > 240) throw new TypeError('缺少或无效的策略标识');
  return v;
}

function bind(db, c, registering) {
  const scope = [text(c.sessionId),text(c.accountId),text(c.edition),text(c.planKey)];
  if (!['legacy','zhiqing'].includes(c.edition) || !/^\d+$/u.test(scope[1]) ||
      !/^\d+$/u.test(text(c.refEntityId)) || !positive(c.stopLossFen) || !positive(c.maxAgeMs)) {
    throw new TypeError('策略目标、额度或时效无效');
  }
  text(c.policyVersion);
  const session = db.prepare(`SELECT s.mode,s.status,s.started_at_ms,p.enabled,p.activation_generation,p.enabled_at_ms
    FROM shadow_plans p JOIN sessions s ON s.id=p.session_id
    WHERE p.session_id=? AND p.account_id=? AND p.edition=? AND p.plan_key=?`).get(...scope);
  if (session?.mode !== 'shadow' || (session.status !== 'running' && !(registering && session.status === 'preparing'))) {
    throw new Error('策略需要本场有归属的模拟计划及有效影子场次');
  }
  let created = false;
  if (registering) {
    created = db.prepare(`INSERT INTO policy_bindings
      (session_id,account_id,edition,plan_key,ref_entity_id,policy_version,stop_loss_fen,max_age_ms)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(...scope,c.refEntityId,c.policyVersion,c.stopLossFen,c.maxAgeMs).changes === 1;
  }
  const policy = db.prepare('SELECT * FROM policy_bindings WHERE '+target).get(...scope);
  if (!policy) throw new Error('评估前须先为本场模拟计划明确登记策略');
  if (policy.ref_entity_id!==c.refEntityId || policy.policy_version!==c.policyVersion ||
      policy.stop_loss_fen!==c.stopLossFen || policy.max_age_ms!==c.maxAgeMs) {
    throw new Error('本场模拟计划已绑定不同广告或策略参数');
  }
  const checkpoint = JSON.parse(policy.checkpoint);
  const prior = checkpoint?.activationGeneration === session.activation_generation ? checkpoint : null;
  return { scope, session, created, prior };
}

export function registerPolicy(db, c) {
  return transaction(db, () => ({created:bind(db,c,true).created}));
}

export function policiesForAccount(db, {sessionId,accountId,edition}) {
  return db.prepare(`SELECT session_id AS sessionId, account_id AS accountId, edition, plan_key AS planKey,
    ref_entity_id AS refEntityId, policy_version AS policyVersion, stop_loss_fen AS stopLossFen,
    max_age_ms AS maxAgeMs FROM policy_bindings WHERE session_id=? AND account_id=? AND edition=? ORDER BY plan_key`)
    .all(text(sessionId),text(accountId),text(edition));
}

let formatterZone, formatter;

// 平台标记只精确到分钟。使用统计日和场次时区还原 UTC。夏令时回拨出现两个瞬间时留待核实。
export function platformTime(snapshot, observedAt, now) {
  const tag = snapshot.platformUpdatedAt;
  const match = /^(\d\d-\d\d)\s+(\d\d):(\d\d)\s*更新$/u.exec(tag);
  if (!match || snapshot.platformUpdates.length!==1 || snapshot.platformUpdates[0]!==tag ||
      snapshot.statDate.slice(5)!==match[1]) return null;
  const expected = snapshot.statDate+'T'+match[2]+':'+match[3]+':00Z';
  const civil = Date.parse(expected);
  if (!Number.isFinite(civil) || new Date(civil).toISOString().slice(0,16)!==expected.slice(0,16)) return null;
  if (!formatter || formatterZone !== snapshot.timeZone) {
    formatter = new Intl.DateTimeFormat('en-US',{timeZone:snapshot.timeZone,timeZoneName:'longOffset'});
    formatterZone = snapshot.timeZone;
  }
  const localDay = new Date(now+offsetMs(formatter,now)).toISOString().slice(0,10);
  if (localDay!==snapshot.statDate) return null;
  const offsets = new Set();
  for (const t of [observedAt-86400000,observedAt,observedAt+86400000]) {
    offsets.add(offsetMs(formatter,t));
  }
  const candidates = [];
  for (const offset of offsets) {
    const instant = civil - offset;
    if (offsetMs(formatter,instant)===offset) candidates.push(instant);
  }
  return candidates.length===1 ? candidates[0] : null;
}

function offsetMs(clock,t) {
  const value = clock.formatToParts(t).find(p=>p.type==='timeZoneName').value;
  if (value==='GMT') return 0;
  const [,sign,h,m,s=0] = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/u.exec(value);
  return (sign==='-'?-1:1)*((Number(h)*60+Number(m))*60+Number(s))*1000;
}

function assess(c, s, session, prior, observed, now) {
  const evidence = { sampleKey:c.sampleKey, baselineKey:prior?.base?.key ?? null,
    activationGeneration:session.activation_generation, enabledAtMs:session.enabled_at_ms,
    deltaSpendFen:null, deltaPaidCount:null };
  const decide = (outcome,reason,next=prior,values={}) =>
    ({result:{outcome,reason,...evidence,...values},next});
  if (observed > now || observed < session.started_at_ms || now-observed > c.maxAgeMs) return decide('wait','sample_age');
  if (prior && observed < prior.observed) return decide('wait','older_sample');
  const blocked = reason => decide('wait',reason,{...prior,observed,base:null});
  const at = platformTime(s,observed,now);
  // 开场所在分钟可含开场前的消耗；首个基线的时间下界必须已经进入本场。
  if (at===null || at>observed || now-at>c.maxAgeMs || at<session.started_at_ms) {
    return blocked('platform_time');
  }
  if (session.enabled!==1) return blocked('plan_disabled');
  // 单靠分钟标签不能断定启用当时的更新时间先后，等待下一次独立更新。
  if (at<=session.enabled_at_ms) return decide('wait','before_activation_update');
  if (prior?.at!=null && at<prior.at) return decide('wait','older_platform_update');
  if (s.listReconciliation!=='matched' && !(c.edition==='zhiqing' && s.listReconciliation==='unavailable')) {
    return blocked('list_integrity');
  }
  const {spendFen:spend,paidCount:paid,entityType} = s;
  if (entityType !== (c.edition==='legacy'?'unit':'project') || !nonnegative(spend) || !nonnegative(paid)) {
    return blocked('missing_entity_metrics');
  }
  if (at===prior?.at) {
    return spend===prior.spend && paid===prior.paid ? decide('wait','same_update') : blocked('conflicting_update');
  }
  const point = {key:c.sampleKey,spend,paid};
  const next = {at,observed,date:s.statDate,spend,paid,base:point};
  if (!prior?.base) return decide('baseline','first_valid_sample',next,{baselineKey:c.sampleKey});
  if (s.statDate!==prior.date || spend<prior.spend || paid<prior.paid || at-prior.at>c.maxAgeMs) {
    return decide('wait','reset_baseline',next,{baselineKey:c.sampleKey});
  }
  const window={deltaSpendFen:spend-prior.base.spend,deltaPaidCount:paid-prior.base.paid};
  if (window.deltaPaidCount>0) return decide('hold','new_platform_paid',next,window);
  if (window.deltaSpendFen>=c.stopLossFen) return decide('pause','zero_new_platform_paid',next,window);
  return decide('hold','within_loss_limit',{...next,base:prior.base},window);
}

/** 本地影子决策。每个绑定的每份观测只生成一个决定，另存请求键映射以备重放。 */
export function evaluateShadow(db, c, nowMs) {
  text(c.key); text(c.sampleKey);
  if (!nonnegative(nowMs)) throw new TypeError('需要 UTC 毫秒时间');
  return transaction(db, () => {
    const {scope,session,prior}=bind(db,c,false);
    const sampleScope=[...scope,c.sampleKey];
    const alias=db.prepare('SELECT * FROM policy_request_keys WHERE session_id=? AND request_key=?').get(c.sessionId,c.key);
    if (alias && (alias.account_id!==c.accountId || alias.edition!==c.edition ||
        alias.plan_key!==c.planKey || alias.sample_key!==c.sampleKey)) throw new Error('策略请求键已绑定其他证据');
    const old=db.prepare('SELECT result FROM policy_decisions WHERE '+target+' AND sample_key=?').get(...sampleScope);
    let result;
    if (old) {
      result=JSON.parse(old.result);
    } else {
      // 每个计划仅取一行广告指标；完整快照（含素材）保留给审计与复盘。
      const recorded=db.prepare(`SELECT o.observed_ms, o.stat_date AS statDate, o.platform_updated AS platformUpdatedAt,
        o.platform_updates_json AS updates, o.reconciliation AS listReconciliation, o.time_zone AS timeZone,
        e.entity_type AS entityType,e.spend_fen AS spendFen,e.paid_count AS paidCount
        FROM observations o LEFT JOIN observation_entities e
        ON (e.session_id,e.account_id,e.edition,e.sample_key)=(o.session_id,o.account_id,o.edition,o.sample_key)
        AND e.entity_id=?
        WHERE o.session_id=? AND o.account_id=? AND o.edition=? AND o.sample_key=?`)
        .get(c.refEntityId,c.sessionId,c.accountId,c.edition,c.sampleKey);
      if (!recorded) throw new Error('该场次目标账户缺少指定采样');
      const evidence={...recorded,platformUpdates:JSON.parse(recorded.updates)};
      const {result:decision,next}=assess(c,evidence,session,prior,recorded.observed_ms,nowMs);
      result=decision;
      if (result.outcome==='pause') {
        const digest=createHash('sha256').update(JSON.stringify(sampleScope)).digest('hex');
        const receipt=applyShadowAction(db,{sessionId:c.sessionId,accountId:c.accountId,edition:c.edition,
          planKey:c.planKey,key:'policy-pause-'+digest,action:'set_enabled',expected:true,value:false},{nowMs});
        if (receipt.outcome!=='simulated') throw new Error('影子暂停未生效');
        result.actionKey='policy-pause-'+digest;
      }
      const checkpoint = next && {...next,activationGeneration:session.activation_generation};
      db.prepare('UPDATE policy_bindings SET checkpoint=? WHERE '+target).run(JSON.stringify(checkpoint),...scope);
      db.prepare('INSERT INTO policy_decisions VALUES(?,?,?,?,?,?)').run(...sampleScope,JSON.stringify(result));
    }
    if (!alias) db.prepare('INSERT INTO policy_request_keys VALUES(?,?,?,?,?,?)')
      .run(c.sessionId,c.key,c.accountId,c.edition,c.planKey,c.sampleKey);
    return {...result,replayed:Boolean(old)};
  });
}
