import {randomUUID} from 'node:crypto';
import {independent, readyForReview} from './safety-common.mjs';

export function createObjectChecks(ctx) {
  const {db, scope, snapshot, now, log, block} = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS td_safety_object_check (
    accountId TEXT PRIMARY KEY, roomId TEXT NOT NULL, deviceId TEXT NOT NULL,
    identities TEXT NOT NULL, results TEXT NOT NULL, token TEXT NOT NULL, checkedAt INTEGER, ended INTEGER NOT NULL
  ) STRICT;`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('td_safety_object_check') WHERE name='ended'").get()) {
    db.exec('ALTER TABLE td_safety_object_check ADD COLUMN ended INTEGER NOT NULL DEFAULT 0');
  }
  const byId = db.prepare('SELECT * FROM td_safety_object_check WHERE accountId=?');
  const save = db.prepare('INSERT OR REPLACE INTO td_safety_object_check VALUES(?,?,?,?,?,?,NULL,0)');
  const remove = db.prepare('DELETE FROM td_safety_object_check WHERE accountId=?');
  const update = db.prepare('UPDATE td_safety_object_check SET results=?,checkedAt=?,ended=? WHERE accountId=? AND token=?');
  const unchecked = db.prepare(`SELECT r.* FROM td_safety_object_check r
    JOIN td_safety_block b ON r.accountId=b.accountId AND r.roomId=b.roomId WHERE r.ended=0 AND b.detail!='checking'`);
  const queue = new Map();
  const tasks = new Map();
  const until = new Map();
  const lifetime = new AbortController();

  function saveObjects({accountId, roomId, deviceId}, identities) {
    const values = identities.map(({edition, id, projectId}) => ({edition, id, projectId, status: 'unknown', observedAt: null}));
    save.run(accountId, roomId, deviceId, JSON.stringify(identities), JSON.stringify(values), randomUUID());
    until.delete(accountId);
  }

  function remember({accountId, roomId, deviceId, scope}) {
    const {targets, anchorId, startedAt, awemeId} = JSON.parse(scope);
    const identities = targets.map(({edition, id, projectId}) => ({company: 'orgalpha', accountId, roomId,
      anchorId, startedAt, awemeId, edition, id, projectId, enabled: false}));
    saveObjects({accountId, roomId, deviceId}, identities);
  }

  function include(row) {
    const {identity} = JSON.parse(row.plan);
    const current = byId.get(row.accountId);
    const same = current?.roomId === identity.roomId && current.deviceId === row.deviceId;
    const identities = same ? JSON.parse(current.identities) : [];
    if (identities.some(item => item.id === identity.id && item.edition === identity.edition)) return;
    saveObjects({...row, roomId: identity.roomId}, [...identities, identity]);
  }

  function observed({accountId, roomId, edition, id, projectId}, {observedAt, value}) {
    const row = byId.get(accountId);
    if (!row || row.roomId !== roomId || row.ended) return;
    const objects = JSON.parse(row.results);
    const item = objects.find(item => item.edition === edition && item.id === id && item.projectId === projectId);
    if (!item) return;
    Object.assign(item, {observedAt, status: value.enabled ? 'enabled' : 'paused'});
    const at = objects.every(item => item.observedAt !== null) ? observedAt : null;
    update.run(JSON.stringify(objects), at, 0, accountId, row.token);
  }

  function visible(row) {
    try { return scope(row.deviceId).accountIds.includes(row.accountId); }
    catch { return false; }
  }

  async function check(row) {
    const {accountId, token, identities, results} = row;
    const current = () => !lifetime.signal.aborted && byId.get(accountId)?.token === token && !!block(accountId);
    const output = JSON.parse(results).map(row => ({...row, status: 'unknown', observedAt: null}));
    for (const [index, identity] of JSON.parse(identities).entries()) {
      if (!current() || !visible(row)) break;
      try {
        const {observedAt, value} = await independent(ctx, identity, identity.startedAt, lifetime.signal);
        if (!current() || !visible(row)) break;
        if (value.projectId !== identity.projectId) continue;
        output[index] = {...output[index], observedAt, status: value.enabled ? 'enabled' : 'paused'};
      } catch {
        if (!current()) return;
      }
    }
    if (current() && update.run(JSON.stringify(output), now(), Number(row.ended), accountId, token).changes) {
      log(null, row.ended ? 'endedCheck' : 'riskCheck', row, '按原授权范围独立核查广告开关。', output);
    }
  }

  function drain() {
    while (queue.size && tasks.size < 3 && !lifetime.signal.aborted) {
      const [id, row] = queue.entries().next().value;
      queue.delete(id);
      const task = check(row).finally(() => {
        tasks.delete(id);
        drain();
      });
      tasks.set(id, task);
      task.catch(() => {});
    }
  }

  function tick() {
    const at = now();
    for (const row of unchecked.all()) {
      const {accountId, roomId, deviceId} = row;
      if (tasks.has(accountId) || queue.has(accountId) || until.get(accountId) > at || !visible(row)) continue;
      until.set(accountId, at + 15_000);
      let room;
      try {
        const view = snapshot(deviceId, [accountId], 'summary');
        room = view.rooms.find(item => item.roomId === roomId);
      } catch {
        continue;
      }
      if (!room || JSON.parse(row.identities).some(identity => identity.startedAt !== room.startedAt ||
          identity.anchorId !== room.anchorId || identity.awemeId !== room.awemeId)) continue;
      const ended = room.status === 'END' && Number.isSafeInteger(room.endedAt) && room.endedAt <= at;
      if (!ended && row.checkedAt !== null) continue;
      const receipt = ctx.store.active(accountId);
      if (receipt?.state === 'pending' && (!ended || !readyForReview(receipt, at) || ctx.busy(receipt.requestId))) continue;
      queue.set(accountId, {...row, ended});
    }
    drain();
  }

  function summary({accountId, roomId}, deviceId, admin) {
    const row = byId.get(accountId);
    if (!row || row.roomId !== roomId || !admin && row.deviceId !== deviceId) return {objects: [], text: ''};
    const objects = JSON.parse(row.results);
    const on = objects.filter(item => item.status === 'enabled').length;
    const off = objects.filter(item => item.status === 'paused').length;
    const text = !on && !off && row.checkedAt === null ? '原授权范围共 ' + objects.length + ' 个对象，广告开关待核实。' :
      (row.ended ? '下播后核查开关，仍开启 ' : '风险触发后核查开关，仍开启 ') + on + ' 个，已暂停 ' + off + ' 个，未核实 ' + (objects.length - on - off) + ' 个。';
    return {objects, text};
  }

  function clear(accountId) {
    until.delete(accountId);
    queue.delete(accountId);
    remove.run(accountId);
  }

  async function idle() {
    while (tasks.size) await Promise.all([...tasks.values()]);
  }

  function close() {
    lifetime.abort();
    queue.clear();
    return idle();
  }
  return {clear, remember, include, observed, tick, summary, idle, close};
}
