import {createHmac} from 'node:crypto';
import {clientError} from './client-analysis.mjs';
import {handle} from './ocean-data.mjs';
import {isAmountFen, isTaskRate} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './server-config.mjs';

const retentionMs = 7 * 86_400_000;
const directoryMs = 300_000;
const limit = 100;
const fields = ['accountId', 'action', 'edition', 'id', 'previous', 'next', 'orderCount', 'sessionSpendFen',
  'targetOrders', 'targetCostFen', 'phase', 'requestId'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const timestamp = value => positive(value) && value <= 8_640_000_000_000_000;
const current = (value, at) => timestamp(value) && value <= at && at - value < directoryMs;
const denied = () => clientError(403, '请核对当前设备的场次、关联广告户和调控权限。');
const invalid = () => clientError(409, '本场托管决策记录或场次信息无效。');
const clockError = () => clientError(409, '本机时间异常，请核对时间后再使用托管决策记录。');

function validDecision(row) {
  if (!hasFields(row, fields, [])) return false;
  const {accountId, action, edition, id, previous, next, orderCount, sessionSpendFen,
    targetOrders, targetCostFen, phase, requestId} = row;
  if (!(accountId === null && action === 'hold') && !isAccountId(accountId) || !count(orderCount) || !count(sessionSpendFen) ||
      !positive(targetOrders) || !positive(targetCostFen) || !positive(targetOrders * targetCostFen)) return false;
  if (action === 'hold') {
    return phase === 'hold' && [edition, id, previous, next, requestId].every(value => value === null);
  }
  if (!['decided', 'verified', 'unconfirmed'].includes(phase) || !isAccountId(id) ||
      !['standard', 'marketing', 'task'].includes(edition) || requestId !== null && !isAccountId(requestId) ||
      phase === 'decided' && requestId !== null || phase === 'verified' && requestId === null) return false;
  if (action === 'adjust') return edition === 'task' && isTaskRate(previous) && isTaskRate(next) && previous !== next;
  if (action === 'budget' || action === 'bid') return isAmountFen(previous) && isAmountFen(next) && previous !== next;
  return action === 'enable' && previous === false && next === true ||
    action === 'pause' && previous === true && next === false;
}

function storedDecision({at, payload}, room) {
  let row;
  try { row = parseServerJson(Buffer.from(payload)); }
  catch { throw invalid(); }
  if (!timestamp(at) || at < room.startedAt || !validDecision(row) || row.accountId !== null && !room.accountIds.includes(row.accountId)) throw invalid();
  return {at, ...row};
}

function validRoom(room, at) {
  return isAccountId(room?.roomId) && isAccountId(room.anchorId) && !!handle(room.awemeId) &&
    (room.company === undefined || room.company === 'orgbravo') && isAccountList(room.accountIds) &&
    room.accountIds.length > 0 && timestamp(room.startedAt) && room.startedAt <= at;
}

function visibleRoom(state, roomId, at) {
  if (!isAccountId(roomId)) throw clientError(400, '请指定完整的房间号。');
  if (state?.company !== 'orgbravo' || state.version !== '2.0' || state.demo !== undefined && state.demo !== false ||
      !Array.isArray(state.rooms) || !Array.isArray(state.accounts) || !isAccountList(state.controlAccountIds)) throw denied();
  const {asOf, health, accounts, controlAccountIds} = state;
  if (health?.directoryReady !== true || !current(asOf, at) || health.directoryAt !== undefined &&
      (!current(health.directoryAt, at) || health.directoryAt > asOf)) {
    throw clientError(409, '中心授权目录暂不可用或已过期。');
  }
  const rooms = state.rooms.filter(room => room?.roomId === roomId);
  const room = rooms[0];
  if (rooms.length !== 1 || !validRoom(room, asOf) || room.partial !== false ||
      !['LIVING', 'END'].includes(room.status) || !isAccountList(accounts.map(row => row?.accountId))) throw denied();
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  const controls = new Set(controlAccountIds);
  if (controlAccountIds.some(id => !byId.has(id)) || !room.accountIds.some(id => controls.has(id))) throw denied();
  for (const id of room.accountIds) {
    const account = byId.get(id);
    if (!account || account.company !== undefined && account.company !== 'orgbravo' || !Array.isArray(account.awemes) ||
        account.awemes.filter(item => item?.awemeId === room.awemeId).length !== 1) throw denied();
  }
  return {room, controls};
}

export function createDecisionLog({db, scope, now}) {
  if (typeof scope !== 'string' || !/^[0-9a-f]{64}$/iu.test(scope) || typeof now !== 'function') {
    throw clientError(503, '本机托管决策记录的设备范围或时钟无效。');
  }
  const key = Buffer.from(scope, 'hex');
  const access = ({roomId, anchorId, awemeId, startedAt, accountIds}) => createHmac('sha256', key)
    .update(JSON.stringify([roomId, anchorId, awemeId, startedAt, [...accountIds].sort()])).digest('hex');

  db.exec(`
    PRAGMA busy_timeout=1000;
    PRAGMA secure_delete=ON;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS decisions (
      sequence INTEGER PRIMARY KEY, access TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS decisions_time ON decisions(at);
    CREATE INDEX IF NOT EXISTS decisions_room ON decisions(access, at DESC, sequence DESC);
    CREATE TRIGGER IF NOT EXISTS decisions_limit AFTER INSERT ON decisions
    BEGIN
      DELETE FROM decisions WHERE at <= NEW.at - ${retentionMs};
      DELETE FROM decisions WHERE sequence IN (
        SELECT sequence FROM decisions WHERE access=NEW.access ORDER BY at DESC, sequence DESC LIMIT -1 OFFSET ${limit}
      );
    END;
  `);
  const insert = db.prepare(`INSERT INTO decisions(access, at, payload)
    SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM decisions WHERE at > ?)`);
  const times = db.prepare('SELECT (SELECT min(at) FROM decisions) AS oldest, (SELECT max(at) FROM decisions) AS latest');
  const expire = db.prepare('DELETE FROM decisions WHERE at <= ?');
  const history = db.prepare(`SELECT at, payload FROM decisions WHERE access=? AND at>? AND at<=?
    ORDER BY at DESC, sequence DESC LIMIT ${limit}`);
  let lastAt = 0;

  function time() {
    const at = now();
    if (!timestamp(at) || at < lastAt) throw clockError();
    lastAt = at;
    return at;
  }

  function record(event) {
    if (!hasFields(event, ['room', ...fields], [])) throw invalid();
    const {room, ...row} = event;
    const at = time();
    if (!validDecision(row) || !validRoom(room, at) || row.accountId !== null && !room.accountIds.includes(row.accountId) ||
        room.status !== 'LIVING' || room.endedAt !== null || room.partial !== false ||
        room.orderCount !== row.orderCount || room.sessionSpendFen !== row.sessionSpendFen ||
        ![room.observedAt, room.ordersAt].every(value => timestamp(value) && value >= room.startedAt && value <= at)) {
      throw invalid();
    }
    if (db.isTransaction) throw clientError(503, '本机托管决策记录需要独立提交。');
    if (insert.run(access(room), at, JSON.stringify(row), at).changes !== 1) throw clockError();
  }

  function read(state, roomId) {
    const at = time();
    const {room, controls} = visibleRoom(state, roomId, at);
    const {oldest, latest} = times.get();
    if (latest > at) throw clockError();
    const cutoff = at - retentionMs;
    if (oldest !== null && oldest <= cutoff) expire.run(cutoff);
    const records = history.all(access(room), cutoff, at)
      .map(entry => storedDecision(entry, room))
      .filter(row => row.accountId === null ? room.accountIds.every(id => controls.has(id)) : controls.has(row.accountId));
    return {ok: true, roomId, records};
  }

  return {record, read};
}
