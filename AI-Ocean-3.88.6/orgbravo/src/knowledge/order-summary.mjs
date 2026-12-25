import {orderCounts} from '../timeline/timeline.mjs';

// Preserve the same received-time ordering as a full review, including ties across merchants.
export function reviewOrders(db,sessionId) {
  const orders=orderCounts(db,sessionId);
  const event=orders.eventCount ? db.prepare(`SELECT source,event_id AS eventId,received_at_ms AS receivedAt
    FROM timeline_order_events WHERE session_id=? ORDER BY received_at_ms DESC,source,event_id LIMIT 1`).get(sessionId) : null;
  return {orders,event};
}

const schema=`
  CREATE TABLE review_order_totals (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    eventCount INTEGER NOT NULL, paidOrders INTEGER NOT NULL, refundedOrders INTEGER NOT NULL, cancelledOrders INTEGER NOT NULL,
    source TEXT, eventId TEXT, receivedAt INTEGER
  ) STRICT;
  CREATE TRIGGER review_order_insert AFTER INSERT ON timeline_order_events
    WHEN EXISTS(SELECT 1 FROM review_order_totals WHERE session_id=NEW.session_id) BEGIN
    UPDATE review_order_totals SET eventCount=eventCount+1 WHERE session_id=NEW.session_id;
    UPDATE review_order_totals SET paidOrders=paidOrders+(NEW.event_type='paid'),
      refundedOrders=refundedOrders+(NEW.event_type='refunded'),cancelledOrders=cancelledOrders+(NEW.event_type='cancelled')
      WHERE session_id=NEW.session_id AND NEW.event_type IN ('paid','refunded','cancelled')
      AND NOT EXISTS(SELECT 1 FROM timeline_order_events WHERE session_id=NEW.session_id
        AND source=NEW.source AND order_id=NEW.order_id AND event_type=NEW.event_type LIMIT 1 OFFSET 1);
    UPDATE review_order_totals SET source=NEW.source,eventId=NEW.event_id,receivedAt=NEW.received_at_ms
      WHERE session_id=NEW.session_id AND (receivedAt IS NULL OR receivedAt<NEW.received_at_ms
        OR (receivedAt=NEW.received_at_ms AND (NEW.source,NEW.event_id)<(source,eventId)));
  END;
  CREATE TRIGGER review_order_delete AFTER DELETE ON timeline_order_events BEGIN
    DELETE FROM review_order_totals WHERE session_id=OLD.session_id;
  END;
  CREATE TRIGGER review_order_update AFTER UPDATE ON timeline_order_events BEGIN
    DELETE FROM review_order_totals WHERE session_id IN (OLD.session_id,NEW.session_id);
  END;`;

/** Runs inside the transaction that publishes a revision. Old stores fill one closed session on demand. */
export function cachedReviewOrders(db,sessionId) {
  const installed=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='review_order_totals' AND type='table'").get();
  // REPLACE can delete a fact without firing DELETE triggers. Each such deletion
  // leaves its session over-counted. Two index seeks establish when SQLite's native
  // whole-table count equals this session's count; shared archives use the scoped index.
  const stored=installed && db.prepare(`SELECT eventCount,paidOrders,refundedOrders,cancelledOrders,source,eventId,receivedAt
    FROM review_order_totals WHERE session_id=$s AND eventCount=CASE
      WHEN NOT EXISTS(SELECT 1 FROM timeline_order_events WHERE session_id<$s)
       AND NOT EXISTS(SELECT 1 FROM timeline_order_events WHERE session_id>$s)
      THEN (SELECT count(*) FROM timeline_order_events)
      ELSE (SELECT count(*) FROM timeline_order_events WHERE session_id=$s) END`).get({s:sessionId});
  if (stored) {
    const {source,eventId,receivedAt,...orders}=stored;
    return {orders,event:stored.eventCount ? {source,eventId,receivedAt} : null};
  }
  const {orders,event}=reviewOrders(db,sessionId);
  if (!installed && !orders.eventCount) return {orders,event};
  if (!installed) db.exec(schema);
  db.prepare('INSERT OR REPLACE INTO review_order_totals VALUES(?,?,?,?,?,?,?,?)').run(sessionId,
    orders.eventCount,orders.paidOrders,orders.refundedOrders,orders.cancelledOrders,
    event?.source??null,event?.eventId??null,event?.receivedAt??null);
  return {orders,event};
}
