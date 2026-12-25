import {isDeepStrictEqual} from 'node:util';

const invalid = () => Object.assign(new Error('请核对事件查询范围和分页参数'), {status: 400});
const positive = n => Number.isSafeInteger(n) && n > 0;
const encode = value => value === null ? null : JSON.stringify(value);

function decode({event, seq, principal, deviceId, binding, baseline, receivedAt, outcome}) {
  return {...JSON.parse(event), seq, principal, deviceId, binding, receivedAt,
    baseline: JSON.parse(baseline), outcome: JSON.parse(outcome)};
}

export function createAgentStore({db, now}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_knowledge_agent_events (
      seq INTEGER PRIMARY KEY, principal TEXT NOT NULL, deviceId TEXT NOT NULL, event TEXT NOT NULL,
      id TEXT AS (event->>'$.id') NOT NULL, roomId TEXT AS (event->>'$.roomId') NOT NULL,
      kind TEXT AS (event->>'$.kind') NOT NULL, binding TEXT NOT NULL, baseline TEXT, receivedAt INTEGER NOT NULL,
      outcome TEXT, UNIQUE(principal,id),
      CHECK(json_type(event,'$.accountIds') IS 'array' AND json_array_length(event,'$.accountIds')>0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS td_knowledge_agent_principal ON td_knowledge_agent_events(principal,seq);
    CREATE INDEX IF NOT EXISTS td_knowledge_agent_room ON td_knowledge_agent_events(roomId,seq);
    CREATE INDEX IF NOT EXISTS td_knowledge_agent_kind ON td_knowledge_agent_events(kind,seq);
    CREATE INDEX IF NOT EXISTS td_knowledge_agent_pending ON td_knowledge_agent_events(seq)
      WHERE kind='decision' AND outcome IS NULL;
  `);
  const insert = db.prepare(`INSERT INTO td_knowledge_agent_events(principal,deviceId,event,binding,baseline,receivedAt)
    VALUES(?,?,?,?,?,?) ON CONFLICT(principal,id) DO NOTHING RETURNING *`);
  const byId = db.prepare('SELECT * FROM td_knowledge_agent_events WHERE principal=? AND id=?');
  const unverified = db.prepare(`SELECT * FROM td_knowledge_agent_events INDEXED BY td_knowledge_agent_pending
    WHERE kind='decision' AND outcome IS NULL AND baseline->>'$.source'='ad' ORDER BY seq LIMIT ?`);
  const update = db.prepare('UPDATE td_knowledge_agent_events SET outcome=? WHERE seq=?');
  const queries = new Map();

  function put({principal, deviceId, event, binding, baseline}) {
    const payload = JSON.stringify(event);
    const saved = insert.get(principal, deviceId, payload, binding, encode(baseline), now());
    if (saved) return {duplicate: false, row: decode(saved)};
    const prior = byId.get(principal, event.id);
    if (!isDeepStrictEqual(JSON.parse(prior.event), JSON.parse(payload))) {
      throw Object.assign(new Error('该事件编号已用于其他内容'), {status: 409});
    }
    return {duplicate: true, row: decode(prior)};
  }

  function find(principal, id) {
    const row = byId.get(principal, id);
    return row ? decode(row) : null;
  }

  function list({accountIds, principal, roomId, kind, limit, before}) {
    if (!Array.isArray(accountIds) || !positive(limit) || limit > 1000 ||
        before != null && !Number.isSafeInteger(before)) throw invalid();
    if (!accountIds.length) return [];
    const filters = [], args = [];
    for (const [condition, value] of [['principal=?', principal], ['roomId=?', roomId], ['kind=?', kind], ['seq<?', before]]) {
      if (value == null) continue;
      filters.push(condition);
      args.push(value);
    }
    filters.push(`NOT EXISTS (SELECT 1 FROM json_each(event,'$.accountIds') AS member
      WHERE member.type<>'text' OR member.value NOT IN (SELECT value FROM json_each(?) WHERE type='text'))`);
    const sql = 'SELECT * FROM td_knowledge_agent_events WHERE ' + filters.join(' AND ') + ' ORDER BY seq DESC LIMIT ?';
    if (!queries.has(sql)) queries.set(sql, db.prepare(sql));
    return queries.get(sql).all(...args, JSON.stringify(accountIds), limit).map(decode);
  }

  function pending(limit) {
    if (!positive(limit)) throw invalid();
    return unverified.all(limit).map(decode);
  }

  function settle(seq, outcome) {
    update.run(encode(outcome), seq);
  }

  return {put, find, list, pending, settle};
}
