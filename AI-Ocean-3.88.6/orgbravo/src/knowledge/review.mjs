import { platformTime } from '../delivery/evaluate.mjs';
import { reviewOrders } from './order-summary.mjs';

// A review refers to immutable observations, decisions and receipts. Platform report
// totals can overlap across rounds; only validated decision windows contain deltas.
function sessionRecord(db, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('需要有效的场次 ID');
  const row = db.prepare(`SELECT id AS sessionId, anchor, room_id AS roomId, mode, status,
    started_at_ms AS startedAtMs FROM sessions WHERE id=?`).get(sessionId);
  if (!row) throw new Error('未知场次');
  return row;
}

const dataSources = {
  observations: {
    select: `SELECT account_id AS accountId, edition, sample_key AS sampleKey, observed_ms AS observedAtMs,
      stat_date AS statDate, platform_updated AS platformUpdatedAt, reconciliation, has_funnel AS funnelRecorded,
      CASE WHEN has_funnel=1 THEN json_extract(snapshot_json,'$.funnelColumns') END AS funnelColumnsJson
      FROM observations WHERE session_id=?`,
    keys: ['accountId','edition','sampleKey'],
    filters: ['accountId','edition','sampleKey'],
  },
  decisions: {
    select: `SELECT d.account_id AS accountId, d.edition, d.plan_key AS planKey, d.sample_key AS sampleKey,
      b.ref_entity_id AS entityId, b.policy_version AS policyVersion, b.stop_loss_fen AS stopLossFen,
      o.observed_ms AS observedAtMs, d.result AS decisionJson
      FROM policy_decisions d JOIN policy_bindings b USING(session_id,account_id,edition,plan_key)
      JOIN observations o USING(session_id,account_id,edition,sample_key) WHERE d.session_id=?`,
    keys: ['accountId','edition','planKey','sampleKey'],
    filters: ['accountId','edition','planKey','sampleKey','entityId'],
  },
  actions: {
    select: `SELECT account_id AS accountId, edition, action_key AS actionKey, plan_key AS planKey,
      recorded_at_ms AS recordedAtMs, result AS receiptJson, json_extract(request,'$.value') AS requestedValue
      FROM shadow_receipts WHERE session_id=?`,
    keys: ['recordedAtMs','actionKey'],
    filters: ['accountId','edition','planKey','actionKey'],
  },
  orders: {
    select: `SELECT source, event_id AS eventId, order_id AS orderId, event_type AS eventType,
      occurred_at_ms AS occurredAtMs, received_at_ms AS receivedAtMs, amount_fen AS amountFen
      FROM timeline_order_events WHERE session_id=?`,
    keys: ['source','orderId','eventType','occurredAtMs','eventId'],
    filters: ['source','orderId','eventType','eventId'],
  },
  transcripts: {
    select: `SELECT h.source, h.segment_id AS segmentId, h.revision, h.start_ms AS startMs,
      h.end_ms AS endMs, h.is_final AS isFinal, r.text
      FROM timeline_segment_heads h JOIN timeline_segment_revisions r
      USING(session_id,source,segment_id,revision) WHERE h.session_id=?`,
    keys: ['source','segmentId'],
    filters: ['source','segmentId'],
  },
};

function shortPlan(plan) {
  if (!plan) return null;
  return {enabled:plan.enabled, budgetFen:plan.budgetFen, bidFen:plan.bidFen,
    templateId:plan.template.id, templateRevision:plan.template.revision};
}

function evidenceRow(kind, row) {
  if (kind === 'observations') {
    const {funnelColumnsJson,...fields} = row;
    return {...fields,funnelRecorded:Boolean(fields.funnelRecorded),
      funnelColumns:funnelColumnsJson === null ? null : JSON.parse(funnelColumnsJson)};
  }
  if (kind === 'decisions') {
    const {decisionJson, ...fields} = row;
    return {...fields, ...JSON.parse(decisionJson)};
  }
  if (kind === 'actions') {
    const {receiptJson, ...fields} = row;
    const {action,outcome,reason,before,after} = JSON.parse(receiptJson);
    if (action === 'set_enabled') fields.requestedValue = Boolean(fields.requestedValue);
    return {...fields, action, outcome, reason, before:shortPlan(before), after:shortPlan(after), mode:'shadow'};
  }
  if (kind === 'transcripts') return {...row,isFinal:Boolean(row.isFinal)};
  return row;
}

function checkFilters(input, allowed) {
  const filters = {};
  for (const [key,value] of Object.entries(input)) {
    if (!allowed.includes(key)) throw new TypeError('此类证据不支持筛选字段 ' + key);
    if (typeof value !== 'string' || !value || value.length > 256) throw new TypeError('证据筛选值无效');
    filters[key] = value;
  }
  return Object.fromEntries(Object.entries(filters).sort(([a],[b]) => a.localeCompare(b)));
}

function compareCursor(cursor, scope) {
  if (cursor != null && (typeof cursor !== 'object' || cursor.scope !== scope)) {
    throw new TypeError('证据游标与查询范围不符');
  }
}

function snapshotPage(db, {sessionId,kind,limit,cursor,scope,filters}) {
  const {accountId,edition,sampleKey,entityId,materialId} = filters;
  if (!accountId || !edition || !sampleKey || (kind === 'materials' && !entityId)) {
    throw new TypeError('广告证据需要 accountId、edition 和 sampleKey，素材另需 entityId');
  }
  const observation = db.prepare(`SELECT snapshot_json, has_funnel FROM observations
    WHERE session_id=? AND account_id=? AND edition=? AND sample_key=?`).get(sessionId,accountId,edition,sampleKey);
  if (!observation) throw new Error('找不到该场次账户下的采样');
  const {entities,funnelColumns=null} = JSON.parse(observation.snapshot_json);
  let items, coverage;
  if (kind === 'ads') {
    items = entityId ? entities.filter(ad => ad.id === entityId) : entities;
  } else {
    const ad = entities.find(ad => ad.id === entityId);
    if (!ad) throw new Error('采样中没有该广告');
    coverage = {type:ad.materials.coverage,totalCount:ad.materials.totalCount,recordedCount:ad.materials.rows.length};
    items = materialId ? ad.materials.rows.filter(row=>row.id === materialId) : ad.materials.rows;
  }
  // The rows in the specified snapshot cannot change under its sample key.
  const index = cursor == null ? 0 : cursor.index;
  if (!Number.isSafeInteger(index) || index < 0 || index > items.length) throw new RangeError('采样游标无效');
  const rows = items.slice(index,index+limit).map(item => {
    if (kind === 'materials') return {accountId,edition,sampleKey,entityId,...item};
    const {materials,...ad} = item;
    return {accountId,edition,sampleKey,...ad,funnel:ad.funnel ?? null,materials:{coverage:materials.coverage,
      totalCount:materials.totalCount,recordedCount:materials.rows.length}};
  });
  const nextCursor = index+rows.length < items.length ? {scope,index:index+rows.length} : null;
  return {sessionId,kind,...(kind === 'ads' ? {funnelRecorded:Boolean(observation.has_funnel),funnelColumns} : {coverage}),rows,nextCursor};
}

/** Query raw evidence. Cursors are scoped to the session, evidence type and filters. */
export function reviewEvidence(db, {sessionId,kind,limit=25,cursor,...input}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('每页需为 1 到 100 条');
  sessionRecord(db,sessionId);
  const nested = kind === 'ads' || kind === 'materials';
  if (!nested && !Object.hasOwn(dataSources,kind)) throw new TypeError('未知复盘证据类型');
  const source = dataSources[kind];
  const allowed = nested ? ['accountId','edition','sampleKey','entityId'] : source.filters;
  const filters = checkFilters(input, kind === 'materials' ? [...allowed,'materialId'] : allowed);
  const scope = JSON.stringify([sessionId,kind,filters]);
  compareCursor(cursor,scope);
  if (nested) return snapshotPage(db,{sessionId,kind,limit,cursor,scope,filters});

  const conditions = Object.keys(filters).map(key => key+'=?');
  const parameters = [sessionId,...Object.values(filters)];
  if (cursor != null) {
    const keys = cursor.keys;
    if (!Array.isArray(keys) || keys.length !== source.keys.length ||
        keys.some((v,i)=> source.keys[i].endsWith('Ms') ? !Number.isSafeInteger(v) : typeof v !== 'string')) {
      throw new TypeError('证据游标键值无效');
    }
    conditions.push('('+source.keys.join(',')+') > ('+keys.map(()=>'?').join(',')+')');
    parameters.push(...keys);
  }
  const where = conditions.length ? ' WHERE '+conditions.join(' AND ') : '';
  const records = db.prepare('SELECT * FROM ('+source.select+')'+where+
    ' ORDER BY '+source.keys.join(',')+' LIMIT ?').all(...parameters,limit+1);
  const rows = records.slice(0,limit).map(row => evidenceRow(kind,row));
  const nextCursor = records.length > limit ? {scope,keys:source.keys.map(key=>rows.at(-1)[key])} : null;
  return {sessionId,kind,rows,nextCursor};
}

function observationRef(row, sampleKey=row.sampleKey) {
  return {kind:'observations',accountId:row.accountId,edition:row.edition,sampleKey};
}

function decisionLesson(db,sessionId,paused) {
  // Select only the latest qualifying window; the decision engine checked the baseline and timestamps.
  const reason = paused ? 'zero_new_platform_paid' : 'new_platform_paid';
  const raw = db.prepare(`SELECT * FROM (${dataSources.decisions.select})
    WHERE json_extract(decisionJson,'$.reason')=? AND json_extract(decisionJson,'$.outcome')=?
    ORDER BY observedAtMs DESC,accountId,edition,planKey,sampleKey LIMIT 1`)
    .get(sessionId,reason,paused ? 'pause' : 'hold');
  if (!raw) return null;
  const row = evidenceRow('decisions',raw);
  const evidence = [{kind:'decisions',accountId:row.accountId,edition:row.edition,planKey:row.planKey,sampleKey:row.sampleKey},
    observationRef(row,row.baselineKey),observationRef(row)];
  if (row.actionKey) evidence.push({kind:'actions',actionKey:row.actionKey});
  const amount = (row.deltaSpendFen/100).toFixed(2);
  return {topic:paused?'stop_loss':'paid_window',title:paused?'回看触发模拟暂停的窗口':'回看有新增平台付费的窗口',
    finding:`本地计划 ${row.planKey} 参考广告 ${row.entityId}。该区间新增消耗 ${amount} 元，平台归因付费新增 ${row.deltaPaidCount} 次。`+
      (paused ? `达到本场 ${(row.stopLossFen/100).toFixed(2)} 元止损线后执行了模拟暂停。` : '当时的规则保留了模拟计划。'),
    nextCheck:paused?'下一场先建立自己的基线，再复核同类窗口和迟到付费；单场模拟无法估计实际暂停会节省多少。':
      '下一场用同口径的新窗口复核新增付费与成本，并对照后台到账情况。',evidence};
}

// Late orders and transcript revisions often reuse the same large, immutable sample.
// Retain just its derived lesson per connection. The digest changes on legacy funnel enrichment.
const lastObservationLesson = new WeakMap();

function observationLesson(db,sessionId) {
  const payload = db.isTransaction ? '' : ', snapshot_json AS snapshot';
  const latest = db.prepare(`SELECT account_id AS accountId, edition, sample_key AS sampleKey,
      digest, stat_date AS statDate ${payload} FROM observations WHERE rowid=(
        SELECT rowid FROM observations WHERE session_id=? AND reconciliation IN ('matched','unavailable')
        ORDER BY observed_ms DESC,account_id,edition,sample_key LIMIT 1)`).get(sessionId);
  if (!latest) return null;
  if (!db.isTransaction) return sampleLesson(latest,JSON.parse(latest.snapshot).entities);
  const key = JSON.stringify([sessionId,latest]);
  const cached = lastObservationLesson.get(db);
  if (cached?.key === key) return structuredClone(cached.lesson);
  const {entities} = JSON.parse(db.prepare(`SELECT snapshot_json FROM observations
    WHERE session_id=? AND account_id=? AND edition=? AND sample_key=?`).get(
    sessionId,latest.accountId,latest.edition,latest.sampleKey).snapshot_json);
  const lesson = sampleLesson(latest,entities);
  lastObservationLesson.set(db,{key,lesson:structuredClone(lesson)});
  return lesson;
}

function sampleLesson(latest,entities) {
  let candidate, sampleAd;
  for (const ad of entities) {
    if (ad.id.length <= 256 && ad.metrics.spendFen != null && ad.metrics.paidCount != null &&
        (!sampleAd || ad.metrics.spendFen > sampleAd.metrics.spendFen)) sampleAd = ad;
    for (const material of ad.materials.rows) {
      if (ad.id.length > 256 || !material.id || material.id.length > 256 ||
          material.metrics.spendFen == null || material.metrics.paidCount == null) continue;
      if (material.metrics.spendFen === 0 && material.metrics.paidCount === 0) continue;
      if (!candidate || material.metrics.spendFen > candidate.material.metrics.spendFen) candidate = {ad,material};
    }
  }
  const ref = observationRef(latest);
  if (!candidate && sampleAd) {
    const {spendFen,paidCount} = sampleAd.metrics;
    return {topic:'ad_observation',title:'用同层级广告建立下场比较基线',
      finding:`${latest.statDate} 采样中${sampleAd.type==='unit'?'单元':'项目'} ${sampleAd.id} 当日累计消耗 ${(spendFen/100).toFixed(2)} 元、平台付费 ${paidCount} 次。`,
      nextCheck:'下一场按同一户、广告层级和统计窗口重新采样。单次累计值不足以判断增量成本或素材表现。',
      evidence:[{...ref,kind:'ads',entityId:sampleAd.id}]};
  }
  if (!candidate) return null;
  const {ad,material} = candidate;
  const {spendFen,paidCount} = material.metrics;
  const coverage = ad.materials.coverage === 'all' ? '该广告的全量素材' : '该广告的入选素材';
  return {topic:'material',title:'下场可复核的素材样例',
    finding:`${latest.statDate} 最近一份对账相符或未提供汇总的采样中，广告 ${ad.id} 下素材 ${material.id} 累计消耗 ${(spendFen/100).toFixed(2)} 元，累计平台付费 ${paidCount} 次。来源为${coverage}。`,
    nextCheck:'先核对素材和父广告，结合本场新增数据、同广告其他素材和回传完整度比较。单次累计值不能说明这条素材引起了成交。',
    evidence:[{...ref,kind:'materials',entityId:ad.id,materialId:material.id}]};
}

export function adjacentSample(db, sessionId, action, entityId, before) {
  const direction = before ? 'DESC' : 'ASC';
  const comparison = before ? '<=' : '>';
  // Keep an intervening bad report visible. Filtering by entity or report validity
  // here would silently jump over contradictory or missing evidence.
  const rows = db.prepare(`SELECT o.account_id AS accountId,o.edition,o.sample_key AS sampleKey,
      o.stat_date AS statDate,o.time_zone AS timeZone,o.observed_ms AS observedAtMs,
      o.platform_updated AS platformUpdatedAt,o.platform_updates_json AS updates,o.reconciliation,
      e.entity_id AS entityId,e.entity_type AS entityType,e.spend_fen AS spendFen,e.paid_count AS paidCount
    FROM observations o LEFT JOIN observation_entities e ON
      (e.session_id,e.account_id,e.edition,e.sample_key)=(o.session_id,o.account_id,o.edition,o.sample_key)
      AND e.entity_id=?
    WHERE o.session_id=? AND o.account_id=? AND o.edition=? AND o.observed_ms ${comparison} ?
    ORDER BY o.observed_ms ${direction},o.sample_key ${direction} LIMIT 2`).all(
    entityId,sessionId,action.accountId,action.edition,action.recordedAtMs);
  return rows.length > 1 && rows[0].observedAtMs === rows[1].observedAtMs ? null : rows[0] ?? null;
}

function reliableTime(row, startedAtMs, maxAgeMs) {
  if (!row.entityId || row.entityType !== (row.edition === 'legacy' ? 'unit' : 'project') ||
      !Number.isSafeInteger(row.spendFen) || !Number.isSafeInteger(row.paidCount) ||
      row.spendFen < 0 || row.paidCount < 0) return null;
  if (row.reconciliation !== 'matched' && !(row.edition === 'zhiqing' && row.reconciliation === 'unavailable')) return null;
  const at = platformTime({...row,platformUpdates:JSON.parse(row.updates)},row.observedAtMs,row.observedAtMs);
  if (at === null || at < startedAtMs || at > row.observedAtMs || row.observedAtMs-at > maxAgeMs) return null;
  return at;
}

function amountActionLesson(db,sessionId,startedAtMs) {
  const raw = db.prepare(`SELECT * FROM (${dataSources.actions.select})
    WHERE json_extract(receiptJson,'$.action') IN ('set_budget','set_bid')
      AND json_extract(receiptJson,'$.outcome')='simulated'
    ORDER BY recordedAtMs DESC,actionKey LIMIT 1`).get(sessionId);
  if (!raw) return null;
  const row = evidenceRow('actions',raw);
  const field = row.action === 'set_budget' ? 'budgetFen' : 'bidFen';
  const lesson = {topic:'amount_action',title:'核对上场模拟金额调整的前后值',
    finding:`本地计划 ${row.planKey} 的${field==='budgetFen'?'预算':'出价'}在模拟账本中从 ${(row.before[field]/100).toFixed(2)} 元调整至 ${(row.after[field]/100).toFixed(2)} 元。`,
    nextCheck:'先确认下场的经营约束和实际取量，再用新的观测窗口评估。模拟收据只证明本地配置变更。',
    evidence:[{kind:'actions',actionKey:row.actionKey}]};
  const binding = db.prepare(`SELECT ref_entity_id AS entityId,max_age_ms AS maxAgeMs FROM policy_bindings
    WHERE session_id=? AND account_id=? AND edition=? AND plan_key=?`).get(sessionId,row.accountId,row.edition,row.planKey);
  if (!binding) {
    lesson.finding += '该计划未绑定参考广告，无法核对动作前后的平台指标。';
    return lesson;
  }
  const before = adjacentSample(db,sessionId,row,binding.entityId,true);
  const after = adjacentSample(db,sessionId,row,binding.entityId,false);
  for (const sample of [before,after]) {
    if (sample) lesson.evidence.push(sample.entityId
      ? {...observationRef(sample),kind:'ads',entityId:binding.entityId} : observationRef(sample));
  }
  const beforeAt = before && reliableTime(before,startedAtMs,binding.maxAgeMs);
  const afterAt = after && reliableTime(after,startedAtMs,binding.maxAgeMs);
  if (beforeAt === null || afterAt === null || before.observedAtMs === row.recordedAtMs || before.statDate !== after.statDate ||
      beforeAt >= row.recordedAtMs || afterAt <= row.recordedAtMs || afterAt-beforeAt > binding.maxAgeMs ||
      after.spendFen < before.spendFen || after.paidCount < before.paidCount) {
    lesson.finding += '动作两侧缺少同日、回传时间独立且指标可比的广告观测。';
    return lesson;
  }
  const deltaSpendFen = after.spendFen-before.spendFen;
  const deltaPaidCount = after.paidCount-before.paidCount;
  lesson.comparison = {entityId:binding.entityId, beforeSampleKey:before.sampleKey, afterSampleKey:after.sampleKey,
    beforePlatformMs:beforeAt,afterPlatformMs:afterAt,deltaSpendFen,deltaPaidCount};
  lesson.finding += `参考广告 ${binding.entityId} 在横跨动作的两次平台更新之间新增消耗 ${(deltaSpendFen/100).toFixed(2)} 元、归因付费 ${deltaPaidCount} 次。该区间包含动作前的时间，无法将变化归因于模拟调整。`;
  return lesson;
}

/** Pure deterministic review of records currently imported for one session. */
export function buildReview(db, sessionId, orderEvidence) {
  const session = sessionRecord(db,sessionId);
  const {orders,event}=orderEvidence ?? reviewOrders(db,sessionId);
  const counts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM session_accounts WHERE session_id=$s) AS accountCount,
    (SELECT COUNT(*) FROM observations WHERE session_id=$s) AS observationCount,
    (SELECT COUNT(*) FROM observations WHERE session_id=$s AND has_funnel=1) AS funnelObservationCount,
    (SELECT COUNT(DISTINCT account_id) FROM observations WHERE session_id=$s) AS observedAccountCount,
    (SELECT COUNT(*) FROM observations WHERE session_id=$s AND reconciliation IN ('mismatch','incomplete')) AS inconsistentObservationCount,
    (SELECT COUNT(*) FROM policy_decisions WHERE session_id=$s) AS decisionCount,
    (SELECT COUNT(*) FROM shadow_receipts WHERE session_id=$s) AS receiptCount,
    (SELECT COUNT(*) FROM timeline_segment_heads WHERE session_id=$s) AS transcriptCount,
    (SELECT COUNT(*) FROM timeline_segment_revisions WHERE session_id=$s) AS transcriptRevisionCount`).get({s:sessionId});
  const coverageNotes = ['广告采样按日累计，跨轮重复的广告或素材金额不能相加。'];
  if (counts.observedAccountCount < counts.accountCount) coverageNotes.push('部分登记账户缺少广告采样。');
  if (counts.funnelObservationCount < counts.observationCount) coverageNotes.push('部分广告采样未记录五维四率字段或列覆盖。');
  if (counts.inconsistentObservationCount) coverageNotes.push('部分采样的广告列表汇总缺失或与明细不符。');
  if (!orders.eventCount) coverageNotes.push('尚未录入后台订单事件，真实成交未知。');
  if (!counts.transcriptCount) coverageNotes.push('尚未录入主播逐字稿。');
  const lessons = [];
  if (counts.decisionCount) {
    for (const paused of [true,false]) {
      const lesson = decisionLesson(db,sessionId,paused);
      if (lesson) lessons.push(lesson);
    }
  }
  if (counts.observationCount) {
    const sample = observationLesson(db,sessionId);
    if (sample) lessons.push(sample);
  }
  if (counts.receiptCount) {
    const action = amountActionLesson(db,sessionId,session.startedAtMs);
    if (action) lessons.push(action);
  }
  if (event) {
    lessons.push({topic:'order_coverage',title:'区分已入库订单与平台归因付费',
      finding:`按来源及订单去重，已记录付款 ${orders.paidOrders} 单、退款 ${orders.refundedOrders} 单、取消 ${orders.cancelledOrders} 单，各类可重叠。`,
      nextCheck:'下场分别核对广告归因与后台同步水位，复查跨场迟到的退款和转录，保留原单归属。',
      evidence:[{kind:'orders'},{kind:'orders',source:event.source,eventId:event.eventId}]});
  }
  return {summary:{...session,...counts,orders,coverageNotes},lessons};
}
