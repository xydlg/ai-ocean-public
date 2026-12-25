import {randomBytes, randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {checkPauseRoom, checkRunning, checkTrialRights, openingPlan, pausePlan, stopLeadMs, trialTerms,
  verifyTrialOpening} from './cold-trial-policy.mjs';
import {matches} from './operations-evidence.mjs';
import {operationExclusion} from './operations-leases.mjs';
import {chargeAt, countsAsCharge, countsAsSent} from './receipt-state.mjs';
import {settings} from './risk.mjs';
import {checkRequest, denied, fail, invalid} from './safety-common.mjs';
import {executeSwitch} from './safety-execution.mjs';

const requestNumber = () => (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();
const active = "state IN ('opening','running','stopping','pending')";
const occupied = () => fail(409, '本户或本场已有操作、试投记录或安全限制，请先核查。');
const pending = '试投回执待核实，请按原请求复核并人工核查开关，勿重复提交。';
const manual = '未能核实试投广告已暂停，请立即按原广告编号人工核查。';

export function createColdTrial(ctx, {rooms, roomBlock, roomLimit, objects}) {
  const {db, store, now, log} = ctx;
  const owner = 'safety:' + randomUUID();
  const {free, checkInterval} = operationExclusion(db);
  const jobs = new Set();
  db.exec(`CREATE TABLE IF NOT EXISTS td_cold_trial (
    trialId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, roomId TEXT NOT NULL, accountId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, stopAt INTEGER NOT NULL,
    requestId TEXT UNIQUE NOT NULL, pauseRequestId TEXT UNIQUE, plan TEXT NOT NULL, configuration TEXT NOT NULL,
    sample TEXT NOT NULL, startRoomFen INTEGER NOT NULL, startSpendFen INTEGER NOT NULL, lastSpendFen INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('opening','running','stopping','pending','stopped','failed','manual')),
    reason TEXT NOT NULL, observedAt INTEGER, enabled INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS td_cold_account ON td_cold_trial(accountId) WHERE ${active};
  CREATE UNIQUE INDEX IF NOT EXISTS td_cold_room ON td_cold_trial(roomId) WHERE ${active};
  CREATE INDEX IF NOT EXISTS td_cold_history ON td_cold_trial(roomId,createdAt);`);
  const get = db.prepare('SELECT * FROM td_cold_trial WHERE trialId=?');
  const live = db.prepare(`SELECT * FROM td_cold_trial WHERE ${active}`);
  const find = db.prepare(`SELECT * FROM td_cold_trial WHERE ${active} AND (accountId=? OR roomId=?)`);
  const unresolved = db.prepare(`SELECT * FROM td_cold_trial WHERE state='pending'
    AND (pauseRequestId=? OR pauseRequestId IS NULL AND requestId=?)`);
  const used = db.prepare(`SELECT 1 FROM td_cold_trial t JOIN td_control_receipt USING(requestId)
    WHERE t.roomId=? AND ${countsAsSent}`);
  const uncertain = db.prepare(`SELECT 1 FROM td_control_receipt WHERE requestId=? AND ${countsAsCharge}`);
  const guarded = db.prepare(`SELECT 1 FROM td_safety_grant WHERE (roomId=? OR accountId=?)
    AND status IN ('armed','checking','pending')`);
  const add = db.prepare(`INSERT INTO td_cold_trial VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,'opening','',NULL,NULL)`);
  const update = db.prepare(`UPDATE td_cold_trial SET state=?,reason=?,observedAt=?,enabled=? WHERE trialId=? AND state=?`);
  const watch = db.prepare("UPDATE td_cold_trial SET sample=?,lastSpendFen=? WHERE trialId=? AND state='running'");
  const stopping = db.prepare(`UPDATE td_cold_trial SET pauseRequestId=?,state='stopping',reason=?
    WHERE trialId=? AND state='running'`);
  const history = db.prepare(`SELECT t.*,CASE WHEN ${countsAsSent} THEN ${chargeAt} END AS sentAt
    FROM td_cold_trial t JOIN td_control_receipt USING(requestId)
    WHERE t.accountId IN (SELECT value FROM json_each(?)) AND (t.deviceId=? OR t.accountId IN (SELECT value FROM json_each(?)))
    ORDER BY t.${active} DESC,t.createdAt DESC,t.rowid DESC LIMIT 1024`);
  const busy = ({accountId, roomId}) => !!find.get(accountId ?? null, roomId ?? null);
  const roomId = accountId => find.get(accountId, null)?.roomId;

  function list(deviceId, {adminAccountIds, controlAccountIds}) {
    const visible = JSON.stringify([...adminAccountIds, ...controlAccountIds]);
    return history.all(visible, deviceId, JSON.stringify(adminAccountIds)).map(row => {
      const {trialId, roomId, accountId, createdAt, expiresAt, stopAt, requestId, pauseRequestId, sentAt,
        state, reason, observedAt, enabled} = row;
      const {identity: {edition, id, projectId}, guard: {budgetFen, limitFen}} = JSON.parse(row.plan);
      return {trialId, roomId, accountId, edition, id, projectId, budgetFen, limitFen,
        durationMinutes: (expiresAt - createdAt) / 60_000, createdAt, expiresAt, stopAt, state, reason,
        requestId, pauseRequestId, sentAt, observedAt, enabled: enabled === null ? null : !!enabled};
    });
  }

  function reserve(deviceId, requestId, plan, at, deadline) {
    store.reserve(requestId, deviceId, owner, plan, at, deadline);
    if (!store.claim(requestId, owner, at)) occupied();
    return store.get(requestId);
  }

  function available(key, at, except) {
    const {accountId, roomId} = key;
    if (ctx.block(accountId) || roomBlock.get(roomId) || rooms.get(key) || guarded.get(roomId, accountId) ||
        used.get(roomId)) occupied();
    free(key, except);
    checkInterval(key, at, except);
  }

  function begin(deviceId, body) {
    const at = now(), trialId = randomUUID(), requestId = requestNumber();
    const guard = trialTerms(body, trialId, at);
    const {roomId, accountId} = body;
    const {expiresAt} = guard;
    const stopAt = expiresAt - stopLeadMs;
    const key = {...body, deviceId};
    ctx.permission(deviceId, accountId, 'trial');
    if (busy(key)) occupied();
    available(key, at);
    const {plan, state, spendFen, configuration} = openingPlan(ctx, roomLimit, key, guard, null, at);
    const receipt = reserve(deviceId, requestId, plan, at, stopAt);
    add.run(trialId, deviceId, roomId, accountId, at, expiresAt, stopAt, requestId, receipt.plan, configuration,
      JSON.stringify(state), state.roomSpendFen, spendFen, spendFen);
    log(deviceId, 'trial', {roomId, accountId, requestId}, '已授权试投一条现有广告及按原编号暂停。',
      {trialId, stopAt, plan, state, spendFen});
    return receipt;
  }

  function authorized(row, plan, at) {
    const {deviceId, accountId, roomId, trialId, createdAt, expiresAt} = row;
    checkTrialRights(ctx, deviceId, accountId, plan.guard, at);
    if (plan.guard.grantId !== trialId || plan.guard.roomId !== roomId || plan.guard.createdAt !== createdAt ||
        plan.guard.expiresAt !== expiresAt || plan.identity.accountId !== accountId ||
        plan.policyVersion !== ctx.projectPolicy.policyVersion || !ctx.permitted(accountId, plan.identity.awemeId) ||
        ctx.block(accountId)) denied();
  }

  function authorize(receipt, plan, first) {
    const at = now(), opening = plan.target.enabled;
    const row = get.get(plan.guard.grantId);
    if (row?.state !== (opening ? 'opening' : 'stopping') || row.deviceId !== receipt.deviceId ||
        (opening ? row.requestId : row.pauseRequestId) !== receipt.requestId ||
        store.active(row.accountId)?.requestId !== receipt.requestId) denied();
    authorized(row, plan, at);
    if (!opening) {
      const opened = store.get(row.requestId);
      if (!equal(plan, pausePlan(JSON.parse(row.plan))) || opened?.state !== 'verified' ||
          opened.plan !== row.plan || opened.deviceId !== row.deviceId) denied();
      checkPauseRoom(ctx, row.deviceId, plan.identity);
      return row.expiresAt;
    }
    if (row.reason || receipt.plan !== row.plan) denied();
    available(row, at, receipt.requestId);
    const key = {...plan.identity, deviceId: row.deviceId};
    const next = openingPlan(ctx, roomLimit, key, plan.guard, JSON.parse(row.sample), at);
    if (!equal(next.plan, plan) || next.spendFen !== row.startSpendFen ||
        next.configuration !== row.configuration || next.state.roomSpendFen !== row.startRoomFen) occupied();
    verifyTrialOpening(first, plan, row.configuration);
    return row.stopAt;
  }

  function mark(row, state, reason, read) {
    const {observedAt = null, value} = read ?? {};
    const enabled = typeof value?.enabled === 'boolean' ? Number(value.enabled) : null;
    if (!update.run(state, reason, observedAt, enabled, row.trialId, row.state).changes) return;
    log(row.deviceId, 'trialState', {...row, requestId: row.pauseRequestId ?? row.requestId}, reason,
      {trialId: row.trialId, state, observedAt, value});
    if (state !== 'manual' && state !== 'pending') return;
    objects.include(row);
    if (!ctx.block(row.accountId)) ctx.trip(row, 'unverified', row.deviceId, reason, false);
  }

  function result(row, receipt, read) {
    const opening = !row.pauseRequestId;
    if (receipt.observed) read = {observedAt: receipt.observedAt, value: JSON.parse(receipt.observed)};
    if (receipt.state === 'pending') return mark(row, 'pending', pending, read);
    if (receipt.state === 'verified' || !opening && receipt.state === 'unchanged') {
      const plan = JSON.parse(row.plan);
      const expected = opening ? plan : pausePlan(plan);
      if (!receipt.observed || !equal(expected, JSON.parse(receipt.plan)) || !matches(expected, 1, read.value) ||
          !Number.isSafeInteger(read.observedAt) || read.observedAt < receipt.createdAt) {
        return mark(row, 'manual', manual);
      }
      if (receipt.recheck) {
        const current = JSON.parse(receipt.recheck);
        if (!Number.isSafeInteger(current.observedAt) || current.observedAt < read.observedAt) {
          return mark(row, 'manual', manual);
        }
        if (!equal({...current.value, related: read.value.related}, read.value)) return mark(row, 'manual', manual, current);
        read = current;
      }
      if (!opening) {
        const reason = row.state === 'pending' ? '原请求已复核。' : row.reason;
        return mark(row, 'stopped', reason + '已独立回读并核实原广告暂停。', read);
      }
      if (row.state === 'opening') {
        mark(row, 'running', '已核实试投广告开启，未授权加量。', read);
        return {row: get.get(row.trialId), reason: row.reason};
      }
      return mark(row, 'manual', manual, read);
    }
    if (uncertain.get(receipt.requestId)) {
      if (row.state !== 'pending') mark(row, 'pending', pending, read);
      return;
    }
    if (opening && !read?.value?.enabled) return mark(row, 'failed', '未能按授权开启试投广告。', read);
    mark(row, 'manual', manual, read);
  }

  async function submit(receipt) {
    const plan = JSON.parse(receipt.plan);
    const {requestId} = receipt;
    const opening = plan.target.enabled;
    const transport = opening ? {...ctx, write: ctx.trialWrite} : ctx;
    let first, read;
    try {
      await ctx.run(requestId, signal => executeSwitch(transport, receipt, plan, {
        owner, signal, authorize: observation => authorize(receipt, plan, observation),
        preflight(value) { first = value; },
        observe(value) {
          authorized(get.get(plan.guard.grantId), plan, now());
          read = value;
        },
      }), false);
    } catch {
      // 写前核对已暂停的原对象时，无须再次提交。
      if (!opening && first && matches(plan, 1, first.value) && equal(settings(first.detail, plan.identity), plan.original)) {
        store.settle(requestId, 0, 'unchanged', first);
      }
    }
    const next = transaction(db, () => {
      store.settle(requestId, 0, 'skipped', null);
      const row = get.get(plan.guard.grantId);
      if (row.state !== (opening ? 'opening' : 'stopping')) return;
      const final = store.get(requestId);
      return result(row, final, final.sentAt === null ? first : read);
    });
    if (next) monitor(next.row, next.reason);
  }

  function schedule(receipt) {
    const job = submit(receipt).catch(() => transaction(db, () => {
      const row = get.get(JSON.parse(receipt.plan).guard.grantId);
      if (row) interrupt(row, '启停核查中断。');
    })).finally(() => jobs.delete(job));
    jobs.add(job);
    job.catch(() => {});
  }

  function pause(row, reason) {
    const receipt = transaction(db, () => {
      const at = now(), plan = pausePlan(JSON.parse(row.plan));
      authorized(row, plan, at);
      const requestId = requestNumber();
      const current = reserve(row.deviceId, requestId, plan, at, row.expiresAt);
      if (!stopping.run(requestId, reason, row.trialId).changes) occupied();
      log(row.deviceId, 'stopTrial', {...row, requestId}, reason, {trialId: row.trialId});
      return current;
    });
    schedule(receipt);
  }

  function monitor(row, reason) {
    try {
      const at = now();
      if (!reason && at >= row.stopAt) reason = '预留暂停和回读时间，结束试投。';
      if (!reason) {
        if (roomBlock.get(row.roomId)) occupied();
        const {state, spendFen, previous} = checkRunning(ctx, roomLimit, row, JSON.parse(row.plan), at);
        if (spendFen !== row.lastSpendFen || !equal(state, {...previous, at})) {
          watch.run(JSON.stringify(state), spendFen, row.trialId);
        }
        return;
      }
    } catch (error) {
      reason = error.publicMessage ?? '试投依据已变化，结束试投。';
    }
    try { pause(row, reason); }
    catch { transaction(db, () => mark(row, 'manual', reason + manual)); }
  }

  function interrupt({accountId, roomId, trialId}, reason) {
    const row = find.get(accountId, null);
    if (!row || row.state === 'pending' || roomId && roomId !== row.roomId || trialId && trialId !== row.trialId) return;
    const requestId = row.pauseRequestId ?? row.requestId;
    store.revoke(now(), row.deviceId, requestId);
    ctx.interrupt(requestId);
    const receipt = store.get(requestId);
    if (row.pauseRequestId && ['verified', 'unchanged'].includes(receipt.state)) result(row, receipt, null);
    else if (receipt.state === 'pending') mark(row, 'pending', reason + pending);
    else if (!row.pauseRequestId && receipt.sentAt === null) mark(row, 'failed', reason + '未提交试投。');
    else mark(row, 'manual', reason + manual);
  }

  function dispatch(deviceId, body, connection) {
    if (connection?.signal?.aborted || ctx.closed()) denied();
    if (body.action === 'trial') return schedule(transaction(db, () => begin(deviceId, body)));
    checkRequest(body, ['trialId'], []);
    if (body.action !== 'stopTrial' || typeof body.trialId !== 'string') invalid();
    const row = get.get(body.trialId);
    if (!row || !(row.deviceId === deviceId && ctx.access(deviceId, row.accountId, 'trial') ||
        ctx.access(deviceId, row.accountId, 'admin'))) denied();
    if (!['opening', 'running'].includes(row.state)) occupied();
    const reason = '已要求提前终止试投。';
    log(deviceId, 'stopTrialRequested', row, reason, {trialId: row.trialId});
    if (row.state === 'running') return monitor(row, reason);
    if (store.get(row.requestId).sentAt === null) return transaction(db, () => interrupt(row, reason));
    update.run(row.state, reason, null, null, row.trialId, row.state);
  }

  function tick() {
    for (const row of live.all()) {
      if (row.state === 'running') {
        monitor(row, '');
        continue;
      }
      if (row.state === 'pending') {
        resolved(row.pauseRequestId ?? row.requestId);
        continue;
      }
      try { authorized(row, JSON.parse(row.plan), now()); }
      catch { transaction(db, () => interrupt(row, '试投授权已失效。')); }
    }
  }

  function resolved(requestId) {
    const row = unresolved.get(requestId, requestId);
    if (!row) return;
    const receipt = store.get(requestId);
    if (receipt.state !== 'pending') transaction(db, () => result(row, receipt, null));
  }

  function accounts(at) {
    return live.all().filter(row => row.state !== 'pending' && row.createdAt <= at && at < row.expiresAt &&
      ctx.access(row.deviceId, row.accountId, 'trial')).map(row => row.accountId);
  }

  function recoverStartup() {
    for (const row of live.all()) interrupt(row, '中心重启，原试投授权已撤销。');
  }

  async function idle() {
    while (jobs.size) await Promise.all([...jobs]);
  }

  function close() {
    transaction(db, () => {
      for (const row of live.all()) interrupt(row, '中心已停止，试投授权已撤销。');
    });
    return idle();
  }

  return {dispatch, tick, close, idle, busy, roomId, accounts, list, recoverStartup, interrupt, resolved,
    handles: action => action === 'trial' || action === 'stopTrial'};
}
