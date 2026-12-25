import {openPrivateDb} from '../runtime/private-db.mjs';
import {clientError} from './client-analysis.mjs';
import {creationReceipt, creationRequest, pendingMessage, sameScope, scopeOf, timestamp} from './creation-client-policy.mjs';
import {intervalMs} from './managed-policy.mjs';
import {handle} from './client-validation.mjs';
import {hasFields, isAccountId, parseServerJson} from './client-validation.mjs';

const conflict = () => clientError(409, '本场或本户已有创建请求，请先核实原回执。');
const invalid = () => clientError(409, '本机创建回执与原授权不一致，请先核实原请求。');
const approvalFields = ['templateId', 'fingerprint', 'budgetFen', 'bidFen', 'awemeId', 'model', 'targetCostFen', 'targetOrders', 'approvedAt'];
const active = "state IN ('running','pending')";
const stopped = '已停止单次创建托管，本次未提交。';

function localReceipt(row, at) {
  const {requestId, state, message} = row;
  const data = parseServerJson(Buffer.from(row.approval));
  if (!hasFields(data, approvalFields, []) || !isAccountId(requestId) || !timestamp(data.approvedAt) || data.approvedAt > at
      || !handle(data.awemeId) || ![data.budgetFen, data.bidFen ?? 1].every(value => Number.isSafeInteger(value) && value > 0)
      || !['running', 'hold', 'failed', 'stopped', 'pending', 'verified', 'projectOnly'].includes(state) || message.length > 512) throw invalid();
  const {templateId, fingerprint, model, targetCostFen, targetOrders} = data;
  creationRequest({action: 'preview', ...scopeOf(row), templateId, fingerprint, model, targetCostFen, targetOrders});
  const local = {ok: true, ...scopeOf(row), requestId, ...data, state, message, createdAt: data.approvedAt, sentAt: null,
    observedAt: null, enabled: null, projectId: null, promotionId: null};
  if (row.reply === null) {
    if (['verified', 'projectOnly'].includes(state)) throw invalid();
    return local;
  }
  const remote = creationReceipt(parseServerJson(Buffer.from(row.reply)), local, at);
  if (remote.state !== state) throw invalid();
  return {...local, ...remote};
}

export function openCreationStore({dataDirectory, scope, now}) {
  if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/u.test(scope)) throw invalid();
  const db = openPrivateDb(dataDirectory, 'creation.sqlite');
  try {
    db.exec(`
      PRAGMA busy_timeout=1000;
      PRAGMA secure_delete=ON;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS creation_request (
        scope TEXT NOT NULL, requestId TEXT NOT NULL, roomId TEXT NOT NULL, accountId TEXT NOT NULL,
        edition TEXT NOT NULL, at INTEGER NOT NULL, approval TEXT NOT NULL, state TEXT NOT NULL,
        message TEXT NOT NULL, reply TEXT, PRIMARY KEY(scope, requestId)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_room ON creation_request(scope,roomId) WHERE ${active};
      CREATE UNIQUE INDEX IF NOT EXISTS active_account ON creation_request(scope,accountId) WHERE ${active};
      CREATE INDEX IF NOT EXISTS search_room ON creation_request(scope,roomId,accountId,edition,at DESC);
    `);
    const stopExpired = db.prepare(`UPDATE creation_request SET state='stopped',message=?
      WHERE scope=? AND state='running' AND reply IS NULL AND at<=?`);
    stopExpired.run(stopped, scope, now() - intervalMs);
    const latest = db.prepare('SELECT * FROM creation_request WHERE scope=? AND requestId=?');
    const history = db.prepare(`SELECT * FROM creation_request WHERE scope=? AND roomId=? AND accountId=? AND edition=?
      ORDER BY at DESC, rowid DESC LIMIT 100`);
    const busy = db.prepare(`SELECT requestId FROM creation_request WHERE scope=? AND (roomId=? OR accountId=?) AND ${active}`);
    const pending = db.prepare("SELECT 1 FROM creation_request WHERE scope=? AND roomId=? AND state='pending'");
    const awaiting = db.prepare(`SELECT * FROM creation_request
      WHERE scope=? AND state='pending' AND at<=? ORDER BY at`);
    const create = db.prepare('INSERT OR IGNORE INTO creation_request VALUES(?,?,?,?,?,?,?,?,?,NULL)');
    const update = db.prepare('UPDATE creation_request SET state=?,message=?,reply=? WHERE scope=? AND requestId=? AND state=? AND reply IS ?');
    const expire = db.prepare(`DELETE FROM creation_request WHERE scope=? AND NOT (${active}) AND at<?`);

    function get(input) {
      const row = latest.get(scope, input.requestId);
      if (!row) return null;
      if (!sameScope(row, input)) throw invalid();
      return localReceipt(row, now());
    }

    function activeRequest({roomId, accountId}) {
      return busy.get(scope, roomId, accountId)?.requestId;
    }

    function begin(grant) {
      const {requestId, roomId, accountId, edition, approvedAt} = grant;
      const data = Object.fromEntries(approvalFields.map(key => [key, grant[key]]));
      expire.run(scope, approvedAt - 7 * 86_400_000);
      if (create.run(scope, requestId, roomId, accountId, edition, approvedAt, JSON.stringify(data),
          'running', '已授权一次，正在核实模板与本场数据。').changes !== 1) throw conflict();
      return get(grant);
    }

    function transition(input, state, message) {
      if (update.run(state, message, null, scope, input.requestId, 'running', null).changes !== 1) throw conflict();
      return get(input);
    }

    function accept(reply, expected) {
      const saved = latest.get(scope, expected.requestId);
      if (saved && !sameScope(saved, expected)) throw invalid();
      const local = saved && localReceipt(saved, now());
      const row = creationReceipt(reply, local ?? expected, now());
      if (!local) return row;
      if (local.state !== 'pending') {
        if (['verified', 'projectOnly'].includes(local.state) && row.state === 'pending') return local;
        if (local.state !== row.state || local.projectId !== row.projectId || local.promotionId !== row.promotionId) throw invalid();
        return local;
      }
      if (local.enabled === true && (row.enabled === null || row.observedAt < local.observedAt)) return local;
      if (['projectId', 'promotionId', 'sentAt'].some(key => local[key] !== null && local[key] !== row[key])
          || row.createdAt < local.approvedAt - 5000) throw invalid();
      if (update.run(row.state, row.message, JSON.stringify(row), scope, row.requestId, 'pending', saved.reply).changes !== 1) throw conflict();
      return get(row);
    }

    function notAccepted(input) {
      const message = '中心确认未受理本次创建，原请求号已封存。';
      update.run('failed', message, null, scope, input.requestId, 'pending', null);
      return get(input);
    }

    function recoverable(before) {
      stopExpired.run(stopped, scope, before);
      return awaiting.all(scope, before).map(row => ({row: localReceipt(row, now()), received: row.reply !== null}));
    }

    return {get, begin, accept, transition, activeRequest, notAccepted, close: () => db.close(),
      awaiting: recoverable,
      pending: roomId => !!pending.get(scope, roomId),
      markPending: grant => transition(grant, 'pending', pendingMessage),
      stop: grant => transition(grant, 'stopped', stopped),
      history: ({roomId, accountId, edition}) => history.all(scope, roomId, accountId, edition).map(row => localReceipt(row, now()))};
  } catch (error) {
    db.close();
    throw error;
  }
}
