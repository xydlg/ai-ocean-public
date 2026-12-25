export function initOperationEvents(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='activity_at'").get()) {
    db.exec('ALTER TABLE operations ADD COLUMN activity_at INTEGER');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS operation_events (
    sequence INTEGER PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id), at INTEGER,
    phase TEXT NOT NULL CHECK(phase IN ('queued','precheck','dispatched','browser','readback','result','recheck')),
    status TEXT NOT NULL, note TEXT, observed INTEGER CHECK(observed IN (0,1))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS operation_events_by_key ON operation_events(operation_id,sequence);
  CREATE INDEX IF NOT EXISTS operation_events_phase ON operation_events(operation_id,phase,sequence);
  CREATE INDEX IF NOT EXISTS operations_auto_round ON operations(round_id,sid,pid)
    WHERE source='auto' AND round_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS operations_recent_activity ON operations(sid,activity_at DESC)
    WHERE activity_at IS NOT NULL;
  CREATE TRIGGER IF NOT EXISTS update_operation_activity AFTER INSERT ON operation_events
    WHEN NEW.at IS NOT NULL BEGIN
      UPDATE operations SET activity_at=NEW.at WHERE id=NEW.operation_id
        AND (activity_at IS NULL OR activity_at<NEW.at);
    END;
  CREATE TRIGGER IF NOT EXISTS operation_event_on_queue AFTER INSERT ON operations
    WHEN NEW.status='queued' BEGIN
      INSERT INTO operation_events(operation_id,at,phase,status,note)
        VALUES(NEW.id,NEW.at,'queued','queued',NEW.note);
    END;
  CREATE TRIGGER IF NOT EXISTS operation_event_legacy_queue BEFORE UPDATE OF status ON operations
    WHEN OLD.status='queued' AND NOT EXISTS(SELECT 1 FROM operation_events WHERE operation_id=OLD.id) BEGIN
      INSERT INTO operation_events(operation_id,at,phase,status,note)
        VALUES(OLD.id,OLD.at,'queued','queued',OLD.note);
    END`);
}

export function appendOperationEvent(db,id,at,phase,status,note=null,observed=null) {
  db.prepare('INSERT INTO operation_events(operation_id,at,phase,status,note,observed) VALUES(?,?,?,?,?,?)')
    .run(id,at,phase,status,note,observed==null?null:Number(observed));
}
