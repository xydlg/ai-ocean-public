import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {dayMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId, isAccountList, hasFields, maxAccounts} from './server-config.mjs';

const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const masked = /[\p{C}\p{Zl}\p{Zp}*＊﹡∗×●•…]/u;
const validLabel = value => typeof value === 'string' && !!value && value.trim() === value &&
  value.length <= 120 && !masked.test(value);
export const completeName = name => validLabel(name) && /\p{L}/u.test(name);
export const reject = (status, message) => Object.assign(new Error(message), {status, publicMessage: message});
export const stale = () => reject(409, '名册版本已更新，请刷新后重新核对');
const invalid = () => reject(400, '请确认完整订单主播编号、姓名、展示名、抖音号和广告户');
const denied = () => reject(403, '抖音号或广告户不在已核实的授权范围内');
const overlaps = (a, b) => a.some(item => b.includes(item));
const stamp = (row, at) => row.effectiveAt <= at && (row.until === null || row.until > at);
const sameConfig = (prior, row) => prior?.source === 'config' && prior.id === row.id && !row.roomId &&
  prior.orderAnchorId === row.orderAnchorId && prior.orderName === row.orderName &&
  isDeepStrictEqual(prior.awemeIds, row.awemeIds);

function configuration(orderNames, orderAnchorIds, anchorLabels) {
  const ids = new Map(Object.entries(orderAnchorIds ?? {}).map(([id, name]) => [name, id]));
  return Object.entries(orderNames ?? {}).map(([awemeId, orderName]) => ({
    id: digest(['td-config', awemeId]), source: 'config', effectiveAt: 0, until: null, roomId: null,
    orderAnchorId: ids.get(orderName) ?? null, orderName, anchorName: anchorLabels?.[awemeId] ?? null,
    awemeIds: [awemeId], accountIds: [], version: 0,
  }));
}

function checked(request, context, version, prior) {
  const {orderAnchorId, orderName, anchorName, accountIds, awemeIds, roomId = null} = request;
  if (!hasFields(request, ['action', 'version', 'orderAnchorId', 'orderName', 'anchorName', 'accountIds',
    'awemeIds', 'effectiveAt', 'confirmed'], ['id', 'roomId']) || request.confirmed !== true ||
    !isAccountId(orderAnchorId) || !completeName(orderName) || !validLabel(anchorName) ||
    !isAccountList(accountIds) || !accountIds.length || !Array.isArray(awemeIds) || !awemeIds.length ||
    awemeIds.length > maxAccounts || new Set(awemeIds).size !== awemeIds.length ||
    !awemeIds.every(id => handle(id) && !masked.test(id)) || roomId !== null && !isAccountId(roomId)) throw invalid();
  const {awemes, allowed} = context;
  const links = awemeIds.map(id => awemes.get(id)?.accountIds ?? []);
  if (links.some(ids => !overlaps(ids, accountIds)) ||
      accountIds.some(id => !allowed.has(id) || !links.some(ids => ids.includes(id)))) throw denied();
  let effectiveAt = request.effectiveAt, endedAt;
  if (roomId) {
    const room = context.room(roomId);
    if (!room || !room.startedAt || awemeIds.length !== 1 || room.awemeId !== awemeIds[0] ||
        room.accountIds.length !== accountIds.length || !room.accountIds.every(id => accountIds.includes(id))) {
      throw reject(409, '场次归属或关联户已变化，请重新核对完整场次');
    }
    effectiveAt = room.startedAt;
    endedAt = room.endedAt;
  }
  return {id: prior?.id ?? randomUUID(), source: 'admin', version, effectiveAt, until: null, endedAt,
    orderAnchorId, orderName, anchorName, roomId, accountIds: [...accountIds].sort(), awemeIds: [...awemeIds].sort()};
}

function checkOverlap(candidate, rows, at) {
  for (const row of rows) {
    if (row.id === candidate.id || row.until === row.effectiveAt ||
        row.until !== null && row.until <= (row.roomId ? at : candidate.effectiveAt)) continue;
    if (row.roomId === candidate.roomId && (row.roomId || overlaps(row.awemeIds, candidate.awemeIds))) {
      throw reject(409, '该抖音号已有生效绑定，请编辑原记录或指定单独场次');
    }
    if (row.orderAnchorId !== null && (row.orderAnchorId === candidate.orderAnchorId) !==
        (row.orderName === candidate.orderName)) throw reject(409, '订单主播编号和完整姓名存在冲突');
    if (!row.roomId && !candidate.roomId && row.orderAnchorId === candidate.orderAnchorId) {
      throw reject(409, '主播已登记，请在原记录中添加抖音号和广告户');
    }
  }
}

export function createRosterStore({db, now, orderNames, orderAnchorIds, anchorLabels}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_roster_audit (
      version INTEGER PRIMARY KEY, at INTEGER NOT NULL, deviceId TEXT NOT NULL, action TEXT NOT NULL,
      id TEXT NOT NULL, effectiveAt INTEGER NOT NULL, entry TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS td_roster_candidate (
      anchorId TEXT NOT NULL, name TEXT NOT NULL, observedAt INTEGER NOT NULL,
      PRIMARY KEY(anchorId, name)
    ) STRICT, WITHOUT ROWID;
  `);
  const config = configuration(orderNames, orderAnchorIds, anchorLabels);
  const readVersion = db.prepare('SELECT coalesce(max(version),0) AS version FROM td_roster_audit');
  const history = db.prepare("SELECT id,effectiveAt,entry FROM td_roster_audit WHERE action!='repair' ORDER BY version");
  const audit = db.prepare('SELECT action,id,at,version FROM td_roster_audit ORDER BY version DESC LIMIT 100');
  const insert = db.prepare('INSERT INTO td_roster_audit VALUES(?,?,?,?,?,?,?)');
  const remember = db.prepare(`INSERT INTO td_roster_candidate VALUES(?,?,?)
    ON CONFLICT DO UPDATE SET observedAt=excluded.observedAt WHERE observedAt<excluded.observedAt`);
  const trim = db.prepare(`DELETE FROM td_roster_candidate WHERE observedAt<? OR (anchorId,name) IN
    (SELECT anchorId,name FROM td_roster_candidate ORDER BY observedAt DESC,anchorId,name LIMIT -1 OFFSET 4096)`);
  const find = db.prepare(`SELECT anchorId AS orderAnchorId,name AS orderName,observedAt
    FROM td_roster_candidate WHERE observedAt BETWEEN ? AND ? ORDER BY observedAt DESC,anchorId,name`);
  const version = () => readVersion.get().version;
  let cached;
  function catalogue() {
    const current = version();
    if (cached?.version === current) return cached;
    const rows = config.map(row => ({...row}));
    const active = new Map(rows.map(row => [row.id, row]));
    for (const {id, entry, effectiveAt} of history.iterate()) {
      const old = active.get(id);
      if (old) old.until = effectiveAt;
      active.delete(id);
      if (!entry) continue;
      const row = JSON.parse(entry);
      if (row.configRoom && sameConfig(old, row) && old.until === row.effectiveAt) {
        old.confirmedRoom = {...row.configRoom, accountIds: row.accountIds};
      } else delete row.configRoom;
      rows.push(row);
      active.set(id, row);
    }
    const handles = new Map(), rooms = new Map();
    for (const row of rows) {
      if (row.roomId) {
        rooms.set(row.roomId, row);
        continue;
      }
      if (row.until === row.effectiveAt) continue;
      for (const id of row.awemeIds) {
        if (!handles.has(id)) handles.set(id, []);
        handles.get(id).push(row);
      }
    }
    cached = {version: current, rows, active, handles, rooms};
    return cached;
  }

  function save(deviceId, request, context, repair) {
    const at = now(), {action, effectiveAt} = request;
    transaction(db, () => {
      const state = catalogue();
      if (request.version !== state.version) throw stale();
      const next = request.version + 1;
      if (action === 'repair') {
        if (!hasFields(request, ['action', 'version', 'roomId'], []) || !isAccountId(request.roomId)) throw invalid();
        repair(request.roomId);
        insert.run(next, at, deviceId, action, request.roomId, at, null);
        return;
      }
      if (!Number.isSafeInteger(effectiveAt) || effectiveAt < beijingMidnight(beijingDay(at)) - 29 * dayMs ||
          effectiveAt > at + 30 * dayMs) throw reject(400, '生效时间超出可调整范围');
      const prior = state.active.get(request.id);
      if (Object.hasOwn(request, 'id') && !prior) throw stale();
      const inactive = prior && context.inactive.has(prior.id);
      if (prior && !context.visible.has(prior.id) && !(inactive && action === 'remove')) throw denied();
      if (action === 'remove') {
        const fields = ['action', 'id', 'effectiveAt', 'version'];
        if (inactive) fields.push('confirmed');
        if (!prior || !hasFields(request, fields, []) || inactive && request.confirmed !== true) throw invalid();
        if (effectiveAt < prior.effectiveAt && prior.effectiveAt <= at) throw stale();
        insert.run(next, at, deviceId, action, prior.id, Math.max(effectiveAt, prior.effectiveAt), null);
        return;
      }
      const row = {...checked(request, context, next, prior), recordedAt: at};
      if (prior && (prior.roomId !== row.roomId || row.effectiveAt < prior.effectiveAt)) {
        throw reject(409, '请保留原绑定的场次范围，或新增单独场次绑定');
      }
      if (prior && !(row.roomId && context.reconfirm(row.roomId)) &&
          ['orderAnchorId', 'orderName', 'anchorName', 'awemeIds', 'accountIds'].every(
        key => JSON.stringify(prior[key]) === JSON.stringify(row[key]))) throw reject(409, '名册内容未变化');
      if (!prior && state.active.size >= maxAccounts * 4) throw reject(409, '名册条目数量已达上限');
      checkOverlap(row, state.rows, at);
      if (sameConfig(prior, row) && prior.anchorName !== row.anchorName) row.configRoom = context.configRoom?.(row);
      insert.run(next, at, deviceId, action, row.id, row.effectiveAt, JSON.stringify(row));
    });
    cached = undefined;
  }

  function observe(pairs, asOf) {
    if (!pairs.length || !Number.isSafeInteger(asOf) || asOf > now()) return;
    transaction(db, () => {
      for (const [id, name] of pairs) if (isAccountId(id) && completeName(name)) remember.run(id, name, asOf);
      trim.run(asOf - 30 * dayMs);
    });
  }

  function candidates(at) {
    const rows = find.all(at - 30 * dayMs, at);
    const ids = new Map(), names = new Map();
    const current = catalogue().rows.filter(row => stamp(row, at));
    for (const {orderAnchorId: id, orderName: name} of [...current, ...rows]) {
      if (!id) continue;
      ids.set(id, ids.has(id) && ids.get(id) !== name ? null : name);
      names.set(name, names.has(name) && names.get(name) !== id ? null : id);
    }
    return rows.map(row => ({...row, conflict: !ids.get(row.orderAnchorId) || !names.get(row.orderName)}));
  }

  function lookup(room, at) {
    const {handles, rooms} = catalogue();
    const pin = rooms.get(room.roomId);
    if (pin && stamp(pin, at)) return pin.awemeIds.includes(room.awemeId) && pin.effectiveAt === room.startedAt ? pin : null;
    const start = room.startedAt ?? at;
    const related = handles.get(room.awemeId);
    if (!related?.some(row => row.effectiveAt <= start)) return undefined;
    const match = related.find(row => stamp(row, start));
    const confirmed = match?.confirmedRoom;
    if (confirmed && confirmed.roomId === room.roomId && (confirmed.startedAt !== start ||
        confirmed.anchorId !== room.anchorId || room.accountIds && !isDeepStrictEqual(confirmed.accountIds, room.accountIds.toSorted()))) return null;
    return match ?? null;
  }

  return {version, catalogue, save, candidates, observe, lookup, audit: () => audit.all().map(row => ({...row}))};
}
