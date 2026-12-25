function immutable(value) {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value)) immutable(child);
  return Object.freeze(value);
}

export function createSessionCache({db, store, maxRows = 16_384, maxBytes = 16 * 1024 * 1024}) {
  const owner = store.digest('owner');
  const changes = db.prepare(`SELECT seq, at, length(payload) AS bytes, hex(substr(payload,-16)) AS tag
    FROM learning_log INDEXED BY learning_room
    WHERE owner=? AND kind='session' AND room=? AND binding=? AND seq>=? ORDER BY seq DESC LIMIT ?`);
  let entries = new Map();

  function read(sessions) {
    const result = new Map(), next = new Map();
    let remaining = maxBytes, capacity = maxRows;
    // 序号和按倒序读取的版本必须来自同一快照。
    db.exec('BEGIN');
    try {
      for (const {roomId, binding, startedAt} of sessions) {
        const query = {roomId, binding, versions: true};
        const prior = entries.get(roomId);
        const cached = prior && prior.binding === binding && prior.startedAt === startedAt ? prior : null;
        if (!capacity || !remaining || cached && (cached.rows.length > capacity || cached.size > remaining)) {
          result.set(roomId, store.list('session', query));
          continue;
        }
        const room = cached?.room ?? store.digest('room', roomId);
        const delta = changes.all(owner, room, binding, cached?.head.seq ?? 0, capacity + 2);
        const last = delta.at(-1);
        if (cached && last?.seq === cached.head.seq && last.at === cached.head.at && last.tag === cached.head.tag) {
          delta.pop();
        } else if (cached) {
          result.set(roomId, store.list('session', query));
          continue;
        }
        const size = delta.reduce((sum, row) => sum + row.bytes, cached?.size ?? 0);
        const count = delta.length + (cached?.rows.length ?? 0);
        if (!count || count > capacity || size > remaining) {
          result.set(roomId, store.list('session', query));
          continue;
        }
        const rows = delta.length ? Object.freeze(store.list('session', {...query, limit: delta.length})
          .map(immutable).concat(cached?.rows ?? [])) : cached.rows;
        next.set(roomId, {binding, startedAt, room, head: delta[0] ?? cached.head, rows, size});
        result.set(roomId, rows);
        remaining -= size;
        capacity -= count;
      }
      db.exec('COMMIT');
      entries = next;
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return {read, clear: () => entries.clear()};
}
