import {isDeepStrictEqual as equal} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {accountLiveAt, dataHoldText, managedDataIssue, managedDetailConflict, validDataHold} from './directory-coverage.mjs';
import {checkGrowth} from './growth-authorization.mjs';
import {createGrowthChecks} from './growth-checks.mjs';
import {confirmedNoRecord, roomBinding, zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {createLeaseRetirement, leaseMs, operationExclusion} from './operations-leases.mjs';
import {reportHold, reportHoldText} from './report-hold.mjs';
import {invalidManagedDetail} from './ad-management.mjs';
import {verifiedRoomAnalysis} from './client-order.mjs';
import {breach, messages, roomGrowthAllowed} from './risk.mjs';
import {checkRequest, denied, fail, invalid, positive} from './safety-common.mjs';
import {isAccountList} from './server-config.mjs';

const actions = new Set(['startRoom', 'renewRoom', 'stopRoom']);
const inactive = () => fail(409, '本场托管已停止、已到期或授权范围不一致。');
const busy = () => fail(409, '本场或关联广告户已有托管、风控限制或待核请求。');
const idsOf = row => JSON.parse(row.sample).identity.ids;
const valid = (row, at) => row.renewedAt <= at && row.leaseUntil > at;

const readOnlyMs = 120_000;
const readOnlyMessage = '该关联广告户仅供整场只读核算，不能领取托管操作或提交写入。';
const changed = () => fail(409, '只读关联户的消耗、广告明细或归属证据已变化，请重新核实整场授权。');

function sameHeldRoom(view, room, prior, at) {
  const {health, asOf} = view;
  const {counters} = prior;
  const {anchorId, awemeId, startedAt, ids, orderBinding} = prior.identity;
  if (!room || health.directoryReady !== true || health.collectorError || health.detailTruncated ||
      !health.throttled && at - counters.firstAt < readOnlyMs ||
      view.company !== 'orgalpha' || view.version !== '2.0' || view.demo || prior.day !== beijingDay(at) || prior.at > at ||
      !positive(health.directoryAt) || health.directoryAt > asOf || at - health.directoryAt >= 300_000 ||
      !positive(asOf) || asOf > at || room.status !== 'LIVING' || room.endedAt !== null || room.reportRegressed ||
      room.anchorId !== anchorId || room.awemeId !== awemeId || room.startedAt !== startedAt ||
      roomBinding(room) !== orderBinding || !isAccountList(room.accountIds) || !equal(room.accountIds.toSorted(), ids) ||
      room.observedAt !== counters.roomAt || room.observedAt > asOf || room.overlap || room.corrected ||
      !Array.isArray(room.spendByAccount) || room.spendByAccount.length !== ids.length ||
      view.rooms.some(other => other !== room && (other.roomId === room.roomId || other.status !== 'PREPARING' &&
        (other.anchorId === anchorId || other.awemeId === awemeId) && (other.endedAt == null || other.endedAt > startedAt)))) return false;
  const analysis = verifiedRoomAnalysis(room, asOf, at);
  if (!analysis || health.ordersEnabled !== false || analysis.count !== counters.paidCount ||
      analysis.spendFen !== counters.spendFen || analysis.through !== counters.through) return false;
  const reports = new Map(room.spendByAccount.map(row => [row.accountId, row]));
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  return accounts.size === view.accounts.length && ids.every(id => {
    const report = reports.get(id);
    if (!report || report.at !== counters['at' + id] || report.fen !== counters['cost' + id]) return false;
    const account = accounts.get(id);
    const links = account?.awemes?.filter(link => link.awemeId === awemeId);
    return links?.length === 1 && [account, links[0]].every(row => row.valid !== false &&
      (row.accountId === undefined || row.accountId === id) && (row.company === undefined || row.company === view.company));
  });
}

function recovered(view, roomId, state, hold, at) {
  const room = view?.rooms.find(row => row.roomId === roomId);
  if (!room || view.health.detailTruncated || view.health.throttled || view.health.collectorError ||
      view.asOf > at || room.observedAt < hold.since || managedDataIssue(view, room)) return false;
  const fresh = time => positive(time) && time >= room.startedAt && time <= view.asOf &&
    at - time < readOnlyMs && beijingDay(time) === state.day;
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  return accounts.size === view.accounts.length && state.identity.ids.every(id => {
    const row = accounts.get(id);
    if (!row || managedDetailConflict(row)) return false;
    const fen = state.counters['cost' + id];
    if (confirmedNoRecord(row, fen, room, view.asOf, at)) return true;
    if (!fresh(row.costAt) || !Number.isSafeInteger(row.costFen) || row.costFen < 0) return false;
    if (zeroSpendWithoutDetail(row, fen)) return true;
    const {detail, detailAt, metricsAt = detailAt} = row;
    return row.stale === false && !row.detailOmitted && !row.analysisCore && !row.detailPartial &&
      detail?.partial === false && !detail.truncated && (detail.company === undefined || detail.company === view.company) &&
      (detail.accountId === undefined || detail.accountId === id) && ['standard', 'marketing', 'tasks', 'materials'].every(key =>
        Array.isArray(detail[key])) && fresh(detailAt) && fresh(metricsAt) && metricsAt >= detailAt && metricsAt > hold.since;
  });
}

function heldSample(view, roomId, prior, at) {
  const room = view?.rooms?.find(row => row?.roomId === roomId);
  if (!prior || room?.reportRegressed !== true || prior.at > at || prior.day !== beijingDay(at)) return;
  const hold = reportHold(view, room, prior.identity, at);
  const last = prior.reportHold;
  if (!hold || hold.since <= prior.counters.through || hold.previousFen < prior.roomSpendFen ||
      last && (hold.since !== last.since || hold.observedAt < last.observedAt || hold.previousFen !== last.previousFen ||
        hold.observedAt === last.observedAt && !equal(hold, last))) return;
  return {...prior, reportHold: hold};
}

function emptyAccount(view, room, account, at) {
  const {accountId, detail, detailAt, costAt, costFen, metricsAt = detailAt} = account;
  const fresh = time => Number.isSafeInteger(time) && time >= room.startedAt && time <= view.asOf &&
    at - time < readOnlyMs && beijingDay(time) === beijingDay(at);
  const liveAt = accountLiveAt(room, accountId);
  const links = account.awemes?.filter(row => row.awemeId === room.awemeId);
  if (costFen !== 0 || account.stale !== false || account.budgetCoverage !== 'confirmed' ||
      account.valid === false || links?.length !== 1 || links[0].valid === false ||
      account.detailPartial !== false || account.detailOmitted !== false || account.detailIssues?.length ||
      detail?.partial !== false || detail.truncated || detail.issues?.length ||
      detail.accountId !== undefined && detail.accountId !== accountId ||
      detail.company !== undefined && detail.company !== view.company ||
      ![liveAt, costAt, detailAt, metricsAt].every(fresh) || metricsAt < detailAt ||
      !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key]) && !detail[key].length)) return;
  return {accountId, liveAt, costAt, detailAt, metricsAt};
}

function readOnlyEvidence(view, roomId, state, prior, at, protectedAccount) {
  const {ids} = state.identity;
  const room = view?.rooms.find(row => row.roomId === roomId);
  if (!room || ids.length < 2 || !state.roomSpendFen || view.company !== 'orgalpha' || view.demo ||
      view.health.directoryReady !== true || view.health.throttled || view.health.collectorError ||
      view.health.detailTruncated || !positive(view.asOf) || view.asOf > at ||
      !state.reportHold && (room.adAttribution ?? room.orderAnalysis?.adAttribution)?.scope !== 'account') {
    if (prior) changed();
    return [];
  }
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  if (accounts.size !== view.accounts.length || !ids.every(id => accounts.has(id))) {
    if (prior) changed();
    return [];
  }
  const evidence = [];
  for (const previous of prior ?? ids.map(accountId => ({accountId}))) {
    const id = previous.accountId;
    const proof = state.counters['cost' + id] === 0 && !protectedAccount(id) && emptyAccount(view, room, accounts.get(id), at);
    const reports = state.reportHold && room.spendByAccount?.filter(row => row.accountId === id);
    const liveAt = !state.reportHold ? state.counters['at' + id] :
      reports?.length === 1 && reports[0].fen === 0 && reports[0].at;
    if (!proof || proof.liveAt !== liveAt ||
        prior && ['liveAt', 'costAt', 'detailAt', 'metricsAt'].some(key => proof[key] < previous[key])) {
      if (prior) changed();
      continue;
    }
    evidence.push(proof);
  }
  return evidence;
}

function createRoomOwnership(db) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_safety_room_member (
    accountId TEXT NOT NULL, leaseId TEXT NOT NULL, readOnly INTEGER NOT NULL CHECK (readOnly IN (0,1)),
    PRIMARY KEY(accountId,leaseId)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS temp.td_safety_room_writer ON td_safety_room_member(accountId) WHERE readOnly=0;
  CREATE INDEX IF NOT EXISTS temp.td_safety_room_scope ON td_safety_room_member(leaseId,accountId);
  CREATE TEMP TRIGGER IF NOT EXISTS td_safety_room_release AFTER DELETE ON td_safety_room_lease
    BEGIN DELETE FROM td_safety_room_member WHERE leaseId=OLD.leaseId; END;
  CREATE TEMP TRIGGER IF NOT EXISTS td_safety_room_read_only BEFORE UPDATE OF state ON main.td_control_receipt
    WHEN NEW.state='pending' AND EXISTS (
      SELECT 1 FROM td_safety_room_member WHERE accountId=NEW.accountId AND readOnly=1)
    BEGIN SELECT RAISE(ABORT,'${readOnlyMessage}'); END;`);
  const reserve = db.prepare(`INSERT INTO td_safety_room_member SELECT $accountId,$leaseId,$readOnly
    WHERE NOT EXISTS (SELECT 1 FROM td_safety_room_member WHERE accountId=$accountId AND (readOnly=0 OR $readOnly=0))`);
  const members = db.prepare('SELECT accountId,readOnly FROM td_safety_room_member WHERE leaseId=? ORDER BY accountId');
  const byRoom = db.prepare('SELECT * FROM td_safety_room_lease WHERE roomId=?');
  const related = db.prepare(`SELECT l.* FROM td_safety_room_member m JOIN td_safety_room_lease l USING(leaseId)
    WHERE m.accountId=? ORDER BY l.createdAt,l.roomId`);

  function get({roomId, accountId}) {
    if (roomId != null) return byRoom.get(roomId) ?? related.get(accountId ?? null);
    const [row, ...others] = related.all(accountId);
    return others.length ? {...row, others} : row;
  }

  function claim(roomId, leaseId, state) {
    if (byRoom.get(roomId)) fail(409, '本场已有托管授权，请先停止原授权。');
    const readers = new Set(state.readOnly?.map(row => row.accountId));
    for (const accountId of state.identity.ids) {
      const readOnly = Number(readers.has(accountId));
      if (!reserve.run({accountId, leaseId, readOnly}).changes) {
        fail(409, `广告户 ${accountId} 已关联其他场次的托管。仅两场均已核实为只读时可共享，同户禁止跨场写入。`);
      }
    }
    return readers;
  }

  function verify(leaseId, prior) {
    const rows = members.all(leaseId);
    if (!equal(rows.map(row => row.accountId), prior.identity.ids)) inactive();
    if (!equal(rows.filter(row => row.readOnly).map(row => row.accountId),
        prior.readOnly?.map(row => row.accountId) ?? [])) changed();
  }

  return {get, claim, verify};
}

export function* activeRoomLeases(db, at) {
  if (!db.prepare("SELECT 1 FROM sqlite_temp_schema WHERE name='td_safety_room_lease'").get()) return;
  const active = db.prepare(`SELECT deviceId,roomId,leaseUntil,accountId,
    json_extract(sample,'$.identity.awemeId') AS awemeId
    FROM td_safety_room_lease l JOIN td_safety_room_member USING(leaseId)
    WHERE renewedAt<=? AND leaseUntil>? ORDER BY l.rowid,accountId`);
  yield* active.iterate(at, at);
}

export function createRoomMandates(ctx, {roomBlock, roomLimit}) {
  const {db, now, scope, block, policy, armed, store, log, snapshot, interrupt, permitted, roomSample, sample} = ctx;
  const {free} = operationExclusion(db);
  const retire = createLeaseRetirement(ctx);
  // 中心独占连接，整场授权不进入备份，重启后必须重新确认。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_safety_room_lease (
    roomId TEXT PRIMARY KEY, leaseId TEXT UNIQUE NOT NULL, deviceId TEXT NOT NULL,
    createdAt INTEGER NOT NULL, renewedAt INTEGER NOT NULL, leaseUntil INTEGER NOT NULL,
    targetCostFen INTEGER NOT NULL, targetOrders INTEGER NOT NULL, sample TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS td_safety_room_start ON td_safety_event(json_extract(evidence,'$.leaseId'))
    WHERE action='startRoom';`);
  const all = db.prepare('SELECT * FROM td_safety_room_lease');
  const {get, claim, verify} = createRoomOwnership(db);
  const byId = db.prepare('SELECT * FROM td_safety_room_lease WHERE leaseId=?');
  const used = db.prepare(`SELECT actor,roomId,accountId FROM td_safety_event WHERE action='startRoom'
    AND json_extract(evidence,'$.leaseId')=? ORDER BY accountId`);
  const add = db.prepare('INSERT INTO td_safety_room_lease VALUES(?,?,?,?,?,?,?,?,?)');
  const update = db.prepare('UPDATE td_safety_room_lease SET renewedAt=?,leaseUntil=?,sample=? WHERE leaseId=?');
  const remove = db.prepare('DELETE FROM td_safety_room_lease WHERE leaseId=?');
  const revoke = db.prepare(`UPDATE td_managed_lease SET leaseUntil=NULL
    WHERE roomId=? AND leaseUntil IS NOT NULL AND json_extract(scope,'$.roomLeaseId')=?`);
  const growth = createGrowthChecks(ctx);
  const stopping = db.prepare("SELECT 1 FROM td_safety_grant WHERE accountId=? AND status IN ('checking','pending')");
  const protectedAccount = id => policy(id) || armed(id) || stopping.get(id) || ctx.trials?.busy({accountId: id});

  function inspect(row, ids, prior, withHistory, renewing) {
    const {deviceId, roomId} = row;
    const rights = scope(deviceId);
    const managed = new Set(rights.managedAccountIds);
    if (!ids.every(id => managed.has(id))) denied();
    const view = snapshot(deviceId, rights.accountIds, 'summary');
    const at = now();
    if (prior?.reportHold && row.leaseUntil === prior.reportHold.until && at >= row.leaseUntil) {
      fail(409, reportHoldText(prior.reportHold, true));
    }
    if (prior && !valid(row, at)) inactive();
    if (prior) verify(row.leaseId, prior);
    if (prior?.dataHold && !validDataHold(prior.dataHold, at)) inactive();
    const room = view?.rooms?.find(item => item?.roomId === roomId);
    const issue = prior && !prior.reportHold && managedDataIssue(view, room);
    const {state: measured, code} = roomSample(view, roomId, prior, at);
    let state = measured;
    // 旧快照只可证明原场次和原读数没有变化，等待中不更新采样时刻。
    if (!state && (issue || prior?.dataHold) && code === 'stale' && sameHeldRoom(view, room, prior, at)) {
      state = {...prior};
    }
    state ??= heldSample(view, roomId, prior, at);
    if (prior && measured && !issue && invalidManagedDetail(view, room)) {
      fail(409, messages.stale);
    }
    if (prior?.reportHold && measured && (measured.counters.through <= prior.reportHold.observedAt ||
        measured.roomSpendFen < prior.reportHold.previousFen)) fail(409, messages.stale);
    if (!state && prior && Array.isArray(view?.rooms)) {
      const matches = view.rooms.filter(room => room?.roomId === roomId);
      const [live] = matches;
      if (matches.length === 1 && live.status === 'LIVING' && (live.anchorId && live.anchorId !== prior.identity.anchorId ||
          live.awemeId && live.awemeId !== prior.identity.awemeId)) {
        fail(409, '本场主播或抖音号已变化，原托管授权不能沿用。');
      }
    }
    if (!state) fail(409, messages[code]);
    if (!equal(ids, state.identity.ids)) fail(409, '请核对本场全部关联广告户和托管权限。');
    if (!ids.every(id => permitted(id, state.identity.awemeId))) denied();
    if (prior && view.accounts.some(row => ids.includes(row.accountId) && managedDetailConflict(row))) fail(409, messages.stale);
    if (issue) state.dataHold = {since: prior.dataHold?.since ?? at, reason: issue};
    else if (prior?.dataHold && !renewing) state.dataHold = prior.dataHold;
    if (roomBlock.get(roomId)) busy();
    const manualLimit = roomLimit.get(roomId, at, at).amount;
    if (manualLimit !== null && state.roomSpendFen >= manualLimit) busy();
    let deadline = Math.min(at + leaseMs, rights.expiresAt ?? Infinity);
    if (state.reportHold) {
      const {previousFen, until} = state.reportHold;
      if (previousFen >= Math.min(manualLimit ?? Infinity, state.growth?.maxRoomSpendFen ?? Infinity,
          row.targetCostFen * row.targetOrders) || ctx.projectPolicy?.collectionPaused ||
          ctx.projectPolicy?.current && !ctx.projectPolicy.current()) busy();
      deadline = Math.min(deadline, until, state.growth?.expiresAt ?? Infinity, state.growth?.plannedEndAt ?? Infinity);
    }
    for (const accountId of ids) {
      if (block(accountId)) busy();
      const existing = policy(accountId);
      if (!existing) continue;
      if (existing.roomId !== roomId || existing.deviceId !== deviceId ||
          existing.createdAt > at || existing.expiresAt <= at) busy();
      const detail = snapshot(deviceId, rights.accountIds, accountId, {monitoring: true});
      const result = sample(detail, existing, JSON.parse(existing.sample), now());
      if (!result.state || breach(result.state, JSON.parse(existing.limits))) busy();
      deadline = Math.min(deadline, existing.expiresAt);
    }
    const details = withHistory || prior?.readOnly?.length ? growth.collect(row, state, prior, view, at) : null;
    const authorization = state.growth ?? prior?.growth;
    if (prior?.dataHold && !state.dataHold && !recovered(details, roomId, state, prior.dataHold, now())) {
      state.dataHold = prior.dataHold;
    }
    if (state.dataHold || prior?.dataHold) {
      if (ctx.projectPolicy?.collectionPaused || ctx.projectPolicy?.current && !ctx.projectPolicy.current()) busy();
      deadline = Math.min(deadline, authorization?.expiresAt ?? Infinity, authorization?.plannedEndAt ?? Infinity);
      if (state.dataHold && authorization) state.strategyHistory = [];
    }
    if (authorization?.autonomous === true) {
      if (prior) {
        if (authorization.issuedAt !== row.createdAt) inactive();
        const {startedAt, awemeId, anchorId} = state.identity;
        const {policyVersion, settingsVersion, managedLimits} = ctx.projectPolicy.fundingSnapshot?.() ?? ctx.projectPolicy;
        checkGrowth(authorization, {roomId, startedAt, awemeId, anchorId, accountIds: ids, leaseId: row.leaseId,
          at, policyVersion, settingsVersion, managedLimits});
      }
      deadline = Math.min(deadline, authorization.expiresAt, authorization.plannedEndAt);
      if (!prior || prior.readOnly?.length) {
        const readers = readOnlyEvidence(details, roomId, state, prior?.readOnly, now(), protectedAccount);
        if (readers.length) state.readOnly = readers;
        for (const reader of readers) {
          deadline = Math.min(deadline, Math.min(reader.liveAt, reader.costAt, reader.detailAt) + readOnlyMs);
        }
      }
    }
    if (deadline <= now() || prior && !valid(row, now())) inactive();
    if (state.reportHold || state.dataHold) {
      for (const accountId of ids) {
        if (store.active(accountId)?.state === 'pending') busy();
        const child = ctx.active(accountId);
        if (child && JSON.parse(child.scope).roomLeaseId === row.leaseId) retire(child, at);
        if (store.active(accountId)) busy();
      }
    }
    return {state, at, deadline, view: details, manualLimit, roomLimitFen:
      Math.min(row.targetCostFen * row.targetOrders, manualLimit ?? Infinity, authorization?.maxRoomSpendFen ?? Infinity)};
  }

  function check(deviceId, target, roomLeaseId, increasing, withHistory) {
    const row = get(target);
    if (!row && roomLeaseId === undefined) return null;
    if (!row || !roomLeaseId || row.leaseId !== roomLeaseId || row.deviceId !== deviceId ||
        row.roomId !== target.roomId) inactive();
    const prior = JSON.parse(row.sample);
    if (!prior.identity.ids.includes(target.accountId)) inactive();
    if (prior.growth?.mode === 'shadow') fail(409, '影子模式仅记录建议，不能提交整场托管操作。');
    if (prior.readOnly?.some(row => row.accountId === target.accountId)) fail(409, readOnlyMessage);
    const current = inspect(row, prior.identity.ids, prior, withHistory, false);
    if (current.state.dataHold) fail(409, dataHoldText(current.state.dataHold));
    const hold = current.state.reportHold ?? prior.reportHold;
    if (hold) fail(409, reportHoldText(hold));
    if (increasing && !roomGrowthAllowed(current.state, row)) {
      fail(409, '本场已达目标或同期归因付费成本不满足放量条件，仍可暂停或下调。');
    }
    return {...row, ...current};
  }

  function growthAuthorization(deviceId, request) {
    const current = check(deviceId, request.target, request.roomLeaseId, true, true);
    return growth.authorize(current, request);
  }

  function stop(row, reason) {
    if (!row) return;
    transaction(db, () => {
      for (const other of row.others ?? []) stop(other, reason);
      const {deviceId, roomId, leaseId} = row;
      if (!remove.run(leaseId).changes) return;
      revoke.run(roomId, leaseId);
      for (const accountId of idsOf(row)) {
        const receipt = store.active(accountId);
        if (receipt?.deviceId === deviceId) {
          const plan = JSON.parse(receipt.plan);
          if (plan.source === 'managed' && plan.identity.roomId === roomId) {
            store.revoke(now(), deviceId, receipt.requestId);
            interrupt(receipt.requestId);
          }
        }
        log(deviceId, 'stopRoom', {roomId, accountId}, reason, {leaseId});
      }
    });
  }

  function expire() {
    for (const row of all.all()) {
      const prior = JSON.parse(row.sample);
      try {
        const {state, deadline} = inspect(row, prior.identity.ids, prior, true, false);
        if (deadline < row.leaseUntil || !equal(state.counters, prior.counters) || !equal(state.readOnly, prior.readOnly) ||
            !equal(state.dataHold, prior.dataHold) ||
            !equal(state.reportHold, prior.reportHold) ||
            !equal(state.strategyHistory, prior.strategyHistory)) {
          update.run(row.renewedAt, Math.min(deadline, row.leaseUntil), JSON.stringify(state), row.leaseId);
        }
      } catch (error) {
        stop(row, error.publicMessage ?? messages.stale);
      }
    }
  }

  function dispatch(deviceId, body) {
    const {action, roomId, accountIds, leaseId, targetCostFen, targetOrders} = body;
    const fields = ['roomId', 'accountIds', 'leaseId'];
    if (action === 'startRoom') fields.push('targetCostFen', 'targetOrders');
    checkRequest(body, fields, action === 'startRoom' ? ['growth'] : action === 'stopRoom' ? ['modelFault'] : []);
    if (Object.hasOwn(body, 'modelFault') && body.modelFault !== true) invalid();
    if (!isAccountList(accountIds) || !accountIds.length) invalid();
    const ids = accountIds.toSorted();
    const answer = (leaseUntil, state) => ({roomId, accountIds, leaseId, leaseUntil,
      ...(state?.dataHold && {dataHold: state.dataHold}),
      ...(state?.reportHold && {reportHold: state.reportHold}),
      ...(state?.growth && {strategyHistory: state.strategyHistory}),
      ...(state?.growthTrial && {growthTrial: state.growthTrial}),
      ...(state?.growth && action === 'startRoom' && {growth: body.growth})});
    return transaction(db, () => {
      if (action === 'startRoom') {
        if (!positive(targetCostFen) || !positive(targetOrders) || !positive(targetCostFen * targetOrders)) invalid();
        if (used.get(leaseId)) fail(409, '本次整场授权编号已使用，重复申请不会新增或延长授权。');
        const {state, at, deadline} = inspect({...body, deviceId}, ids, null, true, false);
        const readers = claim(roomId, leaseId, state);
        for (const accountId of ids) {
          const key = {roomId, accountId};
          const stop = armed(accountId);
          if (stopping.get(accountId) || ctx.trials?.busy(key) || stop &&
              (!state.growth || stop.deviceId !== deviceId || stop.roomId !== roomId || stop.createdAt > at || stop.expiresAt <= at)) busy();
          free(key);
        }
        add.run(roomId, leaseId, deviceId, at, at, deadline, targetCostFen, targetOrders, JSON.stringify(state));
        for (const accountId of ids) {
          const readOnly = readers.has(accountId);
          const reason = readOnly ? '已核实本场及当日零消耗且无广告对象，该关联户仅供只读核算。' :
            '已按本场目标确认全部关联广告户的托管授权。';
          log(deviceId, action, {roomId, accountId}, reason,
            {leaseId, targetCostFen, targetOrders, ...(state.growth && {growth: state.growth}),
              ...(state.growthTrial && {growthTrial: state.growthTrial}), ...(readOnly && {readOnly})});
        }
        return answer(deadline, state);
      }
      const row = byId.get(leaseId);
      if (!row && action === 'stopRoom' && !body.modelFault) {
        const prior = used.all(leaseId);
        if (prior.every(entry => entry.actor === deviceId && entry.roomId === roomId) &&
            equal(prior.map(entry => entry.accountId), ids)) return answer(null);
      }
      if (!row || row.deviceId !== deviceId || row.roomId !== roomId || !equal(idsOf(row), ids)) inactive();
      if (action === 'stopRoom') {
        if (body.modelFault) {
          if (!valid(row, now())) inactive();
          const managed = new Set(scope(deviceId).managedAccountIds);
          if (!ids.every(id => managed.has(id))) denied();
          for (const accountId of ids) log(deviceId, 'modelFault', {roomId, accountId}, messages.modelFault, {leaseId});
        }
        stop(row, body.modelFault ? messages.modelFault : '已停止本场托管。');
        return answer(null);
      }
      const {state, at, deadline} = inspect(row, ids, JSON.parse(row.sample), true, true);
      update.run(at, deadline, JSON.stringify(state), leaseId);
      return answer(deadline, state);
    });
  }

  function accounts(at, deviceId) {
    const ids = new Set();
    for (const row of all.all()) {
      if (!valid(row, at) || deviceId !== undefined && row.deviceId !== deviceId) continue;
      const {ids: members, awemeId} = JSON.parse(row.sample).identity;
      try {
        const managed = new Set(scope(row.deviceId).managedAccountIds);
        if (members.every(id => managed.has(id) && permitted(id, awemeId))) for (const id of members) ids.add(id);
      } catch { continue; }
    }
    return ids;
  }

  function close() {
    for (const row of all.all()) stop(row, '中心已停止，本场托管授权已撤销。');
  }

  return {handles: action => actions.has(action), dispatch, check, growthAuthorization, get, stop, expire, accounts, close};
}
