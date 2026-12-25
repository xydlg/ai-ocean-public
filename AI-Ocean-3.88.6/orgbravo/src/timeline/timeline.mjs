// 订单 source 是商户级命名空间。同一商户的推送、补拉须使用相同来源与事件 ID。
// 接入端须核实订单归属场次；同一单的后续支付、退款等事件沿用该场。逐字稿 source 标识转录通道。
export const timelineSchema = `
CREATE TABLE timeline_order_events (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  source TEXT NOT NULL, event_id TEXT NOT NULL, order_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('click','placed','paid','refunded','cancelled')),
  occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms >= 0),
  received_at_ms INTEGER NOT NULL CHECK(received_at_ms >= 0),
  amount_fen INTEGER CHECK(amount_fen >= 0),
  PRIMARY KEY(source, event_id)
) STRICT;
CREATE INDEX timeline_order_lookup ON timeline_order_events(session_id, source, order_id, event_type, occurred_at_ms, event_id);
CREATE INDEX timeline_event_window ON timeline_order_events(session_id, source, event_type, occurred_at_ms, event_id);
CREATE INDEX timeline_order_session ON timeline_order_events(source, order_id, session_id);
CREATE TRIGGER timeline_check_order_session BEFORE INSERT ON timeline_order_events
WHEN (SELECT session_id FROM timeline_order_events
      WHERE source=NEW.source AND order_id=NEW.order_id LIMIT 1) <> NEW.session_id
BEGIN
  SELECT RAISE(ABORT, '同一商户订单出现不同归属场次');
END;
CREATE TRIGGER timeline_keep_order_scope BEFORE UPDATE OF source, order_id, session_id ON timeline_order_events
WHEN (OLD.source, OLD.order_id, OLD.session_id) <> (NEW.source, NEW.order_id, NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, '已记录的订单归属不可修改');
END;

CREATE TABLE timeline_segment_revisions (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  source TEXT NOT NULL, segment_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0),
  start_ms INTEGER NOT NULL CHECK(start_ms >= 0), end_ms INTEGER NOT NULL CHECK(end_ms > start_ms),
  text TEXT NOT NULL, is_final INTEGER NOT NULL CHECK(is_final IN (0,1)),
  received_at_ms INTEGER NOT NULL CHECK(received_at_ms >= 0),
  PRIMARY KEY(session_id, source, segment_id, revision)
) STRICT;
CREATE TABLE timeline_segment_heads (
  session_id TEXT NOT NULL, source TEXT NOT NULL, segment_id TEXT NOT NULL,
  revision INTEGER NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, is_final INTEGER NOT NULL,
  PRIMARY KEY(session_id, source, segment_id),
  FOREIGN KEY(session_id, source, segment_id, revision)
    REFERENCES timeline_segment_revisions(session_id, source, segment_id, revision)
) STRICT;
CREATE INDEX timeline_segment_start ON timeline_segment_heads(session_id, source, start_ms, segment_id);
CREATE INDEX timeline_longest_span ON timeline_segment_heads(session_id, source, (end_ms - start_ms) DESC);
CREATE TRIGGER timeline_advance_segment AFTER INSERT ON timeline_segment_revisions BEGIN
  INSERT INTO timeline_segment_heads VALUES
    (NEW.session_id, NEW.source, NEW.segment_id, NEW.revision, NEW.start_ms, NEW.end_ms, NEW.is_final)
  ON CONFLICT(session_id,source,segment_id) DO UPDATE SET revision=excluded.revision,
    start_ms=excluded.start_ms, end_ms=excluded.end_ms, is_final=excluded.is_final
  WHERE (excluded.is_final, excluded.revision) > (timeline_segment_heads.is_final, timeline_segment_heads.revision);
END;
`;

const eventTypes = new Set(['click', 'placed', 'paid', 'refunded', 'cancelled']);
const caches = new WeakMap();
function statement(db, sql) {
  let cache = caches.get(db);
  if (!cache) { cache = new Map(); caches.set(db, cache); }
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}
function id(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 256) {
    throw new TypeError(label + ' 必须是非空标识字符串，最长 256 个字符');
  }
  return value;
}
function integer(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(label + ' 必须为非负安全整数');
  return value;
}
function checkType(type) {
  if (!eventTypes.has(type)) throw new TypeError('未知订单事件类型');
}
const eventColumns = `session_id AS sessionId, source, event_id AS eventId, order_id AS orderId,
  event_type AS eventType, occurred_at_ms AS occurredAtMs, received_at_ms AS receivedAtMs, amount_fen AS amountFen`;
const segmentColumns = `r.segment_id AS segmentId, r.revision, r.start_ms AS startMs,
  r.end_ms AS endMs, r.text, r.is_final AS isFinal`;
function segmentRow({segmentId, revision, startMs, endMs, text, isFinal}) {
  return {segmentId, revision, startMs, endMs, text, isFinal:Boolean(isFinal)};
}

export function writeOrderEvent(db, event) {
  const { sessionId, source, eventId, orderId, eventType, occurredAtMs, amountFen = null, receivedAtMs = Date.now() } = event;
  const fields = { sessionId, source, eventId, orderId };
  for (const [key, value] of Object.entries(fields)) id(value, key);
  checkType(eventType);
  integer(occurredAtMs, 'occurredAtMs'); integer(receivedAtMs, 'receivedAtMs');
  if (amountFen !== null) integer(amountFen, 'amountFen');
  const result = statement(db, `INSERT INTO timeline_order_events
    (session_id,source,event_id,order_id,event_type,occurred_at_ms,received_at_ms,amount_fen)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source,event_id) DO NOTHING`)
    .run(sessionId, source, eventId, orderId, eventType, occurredAtMs, receivedAtMs, amountFen);
  if (result.changes) return 'inserted';
  const prior = statement(db, 'SELECT ' + eventColumns + ' FROM timeline_order_events WHERE source=? AND event_id=?').get(source, eventId);
  if (prior.sessionId !== sessionId || prior.orderId !== orderId || prior.eventType !== eventType ||
      prior.occurredAtMs !== occurredAtMs || prior.amountFen !== amountFen) throw new Error('同一来源事件键出现不同事实或场次');
  return 'duplicate';
}

// 同一单可同时出现付款与退款。跨商户汇总时，来源也是订单身份的一部分。
export function orderCounts(db, sessionId, source) {
  const sources = source === undefined ? [] : [source];
  return statement(db, `WITH per_order AS (
      SELECT COUNT(*) AS events, MAX(event_type='paid') AS paid,
        MAX(event_type='refunded') AS refunded, MAX(event_type='cancelled') AS cancelled
      FROM timeline_order_events WHERE session_id=? ${sources.length ? 'AND source=?' : ''} GROUP BY source,order_id
    ) SELECT COALESCE(SUM(events),0) AS eventCount, COALESCE(SUM(paid),0) AS paidOrders,
      COALESCE(SUM(refunded),0) AS refundedOrders, COALESCE(SUM(cancelled),0) AS cancelledOrders
      FROM per_order`).get(sessionId,...sources);
}

/** 本场此来源已入库事件的订单数。来源完整性由接入端的同步水位另行提供。 */
export function orderSummary(db, {sessionId, source}) {
  id(sessionId, 'sessionId');
  id(source, 'source');
  if (!statement(db, 'SELECT 1 FROM sessions WHERE id=?').get(sessionId)) throw new Error('未知场次');
  return { sessionId, source, coverage:'recorded_events', ...orderCounts(db,sessionId,source) };
}

export function writeSegment(db, segment) {
  const { sessionId, source, segmentId, revision, startMs, endMs, text, isFinal, receivedAtMs = Date.now() } = segment;
  for (const [k, v] of Object.entries({sessionId, source, segmentId})) id(v, k);
  for (const [k, v] of Object.entries({revision, startMs, endMs, receivedAtMs})) integer(v, k);
  if (startMs >= endMs || typeof text !== 'string' || !text.trim() || text.length > 32768 || typeof isFinal !== 'boolean') {
    throw new TypeError('转录须有正时长、有效文本和明确的最终稿标记');
  }
  const result = statement(db, `INSERT INTO timeline_segment_revisions
    (session_id,source,segment_id,revision,start_ms,end_ms,text,is_final,received_at_ms) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,source,segment_id,revision) DO NOTHING`)
    .run(sessionId,source,segmentId,revision,startMs,endMs,text,Number(isFinal),receivedAtMs);
  if (result.changes) return 'inserted';
  const old = statement(db, `SELECT ${segmentColumns} FROM timeline_segment_revisions r
    WHERE r.session_id=? AND r.source=? AND r.segment_id=? AND r.revision=?`).get(sessionId,source,segmentId,revision);
  if (old.startMs !== startMs || old.endMs !== endMs || old.text !== text || Boolean(old.isFinal) !== isFinal) {
    throw new Error('同一转录修订键出现不同内容');
  }
  return 'duplicate';
}

const currentSegments = `timeline_segment_heads h JOIN timeline_segment_revisions r
  USING(session_id, source, segment_id, revision)`;
const candidateLimit=100;
const longestSpan=`SELECT end_ms-start_ms FROM timeline_segment_heads
  WHERE session_id=:session AND source=:source ORDER BY (end_ms-start_ms) DESC LIMIT 1`;
const sortedColumns=`${segmentColumns},h.start_ms AS sortTime,h.segment_id AS sortId`;
const atTime=`h.session_id=:session AND h.source=:source AND h.start_ms<=:at AND h.end_ms>:at`;
const localCandidates=span=>`SELECT ${sortedColumns} FROM ${currentSegments} WHERE ${atTime} AND h.start_ms>:at-(${span})`;
const firstCandidates=`ORDER BY sortTime,sortId LIMIT ${candidateLimit+1}`;
const commonCandidates=`${localCandidates(longestSpan)} ${firstCandidates}`;
// 以第 101 长的当前稿限定近端窗口。更早仍覆盖事件的片段时长必然严格超过该值，
// 可按长度索引检查至多 100 条。两段按开始时间互斥，在同一快照中合并、排序和截断。
const outlierCandidates=`WITH cutoff(ms) AS MATERIALIZED (SELECT coalesce((${longestSpan} OFFSET ${candidateLimit}),0))
  ${localCandidates('SELECT ms FROM cutoff')}
  UNION ALL
  SELECT ${sortedColumns} FROM timeline_segment_heads h INDEXED BY timeline_longest_span
    JOIN timeline_segment_revisions r USING(session_id,source,segment_id,revision)
    WHERE ${atTime} AND (h.end_ms-h.start_ms)>(SELECT ms FROM cutoff) AND h.start_ms<=:at-(SELECT ms FROM cutoff)
  ${firstCandidates}`;

/** 只输出发生时刻的关系；只有唯一最终稿会得到 matched 状态。 */
export function alignOrder(db, {sessionId, source, orderId, eventType, transcriptSource, eventId}) {
  for (const [k,v] of Object.entries({sessionId, source, orderId, transcriptSource})) id(v,k);
  checkType(eventType);
  const params = [sessionId,transcriptSource,sessionId,source,orderId,eventType];
  const filter = eventId == null ? '' : ' AND event_id=?';
  if (eventId != null) params.push(id(eventId,'eventId'));
  // 一分钟仅用于选查询路径。另一个连接即使在两次读取之间改稿，两条 SQL 都自行计算完整候选。
  const events = statement(db, `SELECT ${eventColumns},EXISTS(SELECT 1 FROM timeline_segment_heads
    WHERE session_id=? AND source=? AND (end_ms-start_ms)>60000) AS hasLong FROM timeline_order_events
    WHERE session_id=? AND source=? AND order_id=? AND event_type=?${filter} ORDER BY occurred_at_ms,event_id LIMIT 2`).all(...params);
  const base = { relation: 'time_overlap', sessionId, transcriptSource };
  if (!events.length) return { ...base, status: 'event_not_found', event: null, candidates: [] };
  if (events.length > 1) return { ...base, status: 'ambiguous_event', event: null, candidates: [] };
  const {hasLong,...event} = events[0];
  const found = statement(db, hasLong?outlierCandidates:commonCandidates).all({ session:sessionId, source:transcriptSource, at:event.occurredAtMs });
  const candidates = found.slice(0, candidateLimit).map(segmentRow);
  let status = 'gap';
  if (candidates.length > 1) status = 'overlap';
  else if (candidates.length) status = candidates[0].isFinal ? 'matched' : 'provisional';
  return { ...base, status, event, candidates, truncated: found.length > candidates.length };
}

/** 按当前话术版本分页反查事件。重叠句可各自包含同一事件，不能据此累加成交。 */
export function eventsForSegment(db, {sessionId, source, segmentId, orderSource, eventType, limit = 50, cursor}) {
  for (const [k,v] of Object.entries({sessionId, source, segmentId, orderSource})) id(v,k);
  checkType(eventType);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError('每页需为 1 到 200 条');
  const at=cursor?.occurredAtMs, lastId=cursor?.eventId;
  // Keep the revision and event page in one SQLite snapshot. The first row carries
  // the transcript once, followed by the events in keyset order.
  const rows = statement(db, `WITH segment AS MATERIALIZED (
      SELECT ${segmentColumns} FROM ${currentSegments}
      WHERE h.session_id=:sessionId AND h.source=:source AND h.segment_id=:segmentId
    ), page_events AS (
      SELECT ${eventColumns} FROM timeline_order_events
      WHERE session_id=:sessionId AND source=:orderSource AND event_type=:eventType
        AND (occurred_at_ms,event_id)>(coalesce(:at,(SELECT startMs FROM segment)),:lastId)
        AND occurred_at_ms<(SELECT endMs FROM segment)
      ORDER BY occurred_at_ms,event_id LIMIT :count
    )
    SELECT segment.*,NULL AS sessionId,NULL AS source,NULL AS eventId,NULL AS orderId,NULL AS eventType,
      NULL AS occurredAtMs,NULL AS receivedAtMs,NULL AS amountFen FROM segment
    UNION ALL
    SELECT NULL,NULL,NULL,NULL,NULL,NULL,page_events.* FROM page_events
    ORDER BY occurredAtMs,eventId`)
    .all({sessionId,source,segmentId,orderSource,eventType,count:limit+1,at:Number.isSafeInteger(at)?at:null,
      lastId:typeof lastId==='string'?lastId:''});
  if (!rows.length) return { relation:'time_overlap', segment:null, events:[], nextCursor:null };
  const segment=segmentRow(rows[0]);
  const scope = JSON.stringify([sessionId, source, segmentId, orderSource, eventType]);
  if (cursor != null && (cursor.scope !== scope || cursor.revision !== segment.revision)) {
    throw new Error('查询范围或话术修订已改变，请从第一页查询');
  }
  if (cursor != null) {
    integer(at, 'cursor.occurredAtMs');
    if (at < segment.startMs || at >= segment.endMs) throw new RangeError('游标超出当前话术时间范围');
    id(lastId, 'cursor.eventId');
  }
  const events = rows.slice(1,limit+1).map(({segmentId,revision,startMs,endMs,text,isFinal,...event})=>event);
  const last = events.at(-1);
  return { relation:'time_overlap', segment, events,
    nextCursor:rows.length>limit+1 ? {scope, revision:segment.revision,occurredAtMs:last.occurredAtMs,eventId:last.eventId} : null };
}
