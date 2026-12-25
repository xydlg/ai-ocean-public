import {createHmac} from 'node:crypto';
import {analysisFailure, analysisRequest, clientError, collectAnalysis, roundGoal} from './client-analysis.mjs';
import {AnalysisDataError, linkedAccount} from './client-analysis-detail.mjs';
import {managedDataIssue, managedDetailConflict} from './directory-coverage.mjs';
import {adviceStorage, analysisRedactor, claimsOperation} from './advice.mjs';
import {knowledgeRole} from './knowledge-sync.mjs';
import {coversKnowledge, knowledgeAccounts} from './operator-reader.mjs';
import {learningDirectory} from './learning-evidence.mjs';
import {handle, hasFields, isAccountId, isAccountList, isFingerprint} from './client-validation.mjs';

const intervalMs = 120_000;
const freshnessMs = 300_000;
const analysisCooldownMs = 60_000;
const checkIntervalMs = 30_000;
const maxTime = 8_640_000_000_000_000;
const maxTimerMs = 2_147_483_647;
const positive = value => Number.isSafeInteger(value) && value > 0;
const fresh = (time, start, now, limit) => positive(time) && time >= start && time <= now && now - time < limit;
const common = ['action', 'roomId'];
const fields = new Map([
  ['get', common], ['stop', common], ['clear', common],
  ['save', [...common, 'targetCostFen', 'targetOrders']],
  ['start', [...common, 'accountIds', 'model', 'goal', 'durationMinutes']],
]);

function request(body, at) {
  const required = fields.get(body?.action);
  if (!required || !hasFields(body, required, body.action === 'start' ? ['history', 'crossAccount'] : []) || !isAccountId(body.roomId)) {
    throw clientError(400, '个人设置操作、字段或房间号无效。');
  }
  const {action, targetCostFen, targetOrders, durationMinutes} = body;
  if (action === 'save' && (!positive(targetCostFen) || !positive(targetOrders) || !positive(targetCostFen * targetOrders))) {
    throw clientError(400, '目标广告归因付费成本须为正整数分，目标付费次数须为正整数，合计金额须在安全范围内。');
  }
  if (action !== 'start') return {...body};
  const input = analysisRequest(body);
  if (!input.goal || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(body.model)) {
    throw clientError(400, '请填写本场经营目标并选择模型。');
  }
  if (durationMinutes !== null && (!positive(durationMinutes) || durationMinutes > Math.floor((maxTime - at) / 60_000))) {
    throw clientError(400, '只读分析可持续到本场下播，或指定正整数分钟数，到期时间须在有效范围内。');
  }
  const expiresAt = durationMinutes === null ? null : at + durationMinutes * 60_000;
  return {action, at, expiresAt, ...input, accountIds: [...input.accountIds]};
}

function directory(view, at) {
  if (view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo) {
    throw clientError(403, '仅限已连接企业甲中心的正式工作台。');
  }
  if (view.health?.directoryReady !== true || !Array.isArray(view.rooms) || !Array.isArray(view.accounts) ||
      !fresh(view.asOf, 1, at, freshnessMs) ||
      view.health.directoryAt !== undefined && (view.health.directoryAt > view.asOf || !fresh(view.health.directoryAt, 1, at, freshnessMs))) {
    throw clientError(409, '中心授权目录暂不可用或已过期。');
  }
  const rooms = new Map(), accounts = new Map();
  for (const row of view.rooms) {
    if (row) rooms.set(row.roomId, rooms.has(row.roomId) ? null : row);
  }
  for (const row of view.accounts) {
    if (row) accounts.set(row.accountId, accounts.has(row.accountId) ? null : row);
  }
  return {rooms, accounts, view};
}

function visibleRoom({rooms, accounts, view}, roomId, key) {
  const room = rooms.get(roomId);
  if (!room || room.company !== undefined && room.company !== 'orgalpha' || !isAccountList(room.accountIds) || !room.accountIds.length) {
    throw clientError(403, '所选场次超出设备可见范围或关联广告户不明确。');
  }
  if (!isAccountId(room.anchorId) || !handle(room.awemeId)) throw clientError(409, '本场主播平台 ID 或抖音号缺失。');
  for (const id of room.accountIds) {
    if (!linkedAccount(accounts.get(id), room.awemeId)) {
      throw clientError(403, '本场关联广告户的可见范围或抖音号归属已变化。');
    }
  }
  const anchor = key(['anchor', room.anchorId, room.awemeId]);
  const access = key(['history', anchor, roomId, room.startedAt, [...room.accountIds].sort()]);
  return {anchor, access, room, view, linked: room.accountIds.map(id => accounts.get(id))};
}

const hiddenReport = '本轮涉及的知识库资料超出当前授权范围。';

function readOnlyText(text) {
  const content = text.replace(/仅限授权查看(?=[。！？；\r\n]|$)/gu, '');
  return claimsOperation(content) ? '本机提示 · 本轮文字无法核实，请查看采样读数和开关。' : text;
}

function readOnlyAdvice(row) {
  if (![row.reason, row.recheck, row.missing].some(text => typeof text === 'string' && claimsOperation(text))) return row;
  return {...row, action: null, reason: null, recheck: null, missing: '建议含无法核实的操作结果。'};
}

function readableReport({view, room}) {
  const role = knowledgeRole(view);
  const accounts = knowledgeAccounts(view);
  const available = view.health.ordersEnabled === false &&
    room.orderAnalysis?.source === 'ad' && room.orderAnalysis.scope === 'room';
  const history = role?.local && available;
  const logs = history && role.read && (role.admin || isAccountList(view.controlAccountIds) &&
    room.accountIds.every(id => view.controlAccountIds.includes(id)));
  const operator = /\r?\n\r?\n(?:投手经验|开场参考|[投手经验开场参考]{0,3}［已隐藏］(?:[投手经验开场参考]|［已隐藏］){0,3}) · /u;
  const comparison = /\r?\n\r?\n(?:历史复核|[历史复核]{0,3}［已隐藏］(?:[历史复核]|［已隐藏］){0,3}) · /u;
  return (text, detail) => {
    if (text === hiddenReport || detail?.referenceReport) {
      const report = detail?.referenceReport;
      if (!available || !coversKnowledge(accounts, report?.accountIds) ||
          !coversKnowledge(new Set(report.accountIds), room.accountIds) || typeof report.text !== 'string' ||
          typeof report.local !== 'boolean' || report.local && !logs) return hiddenReport;
      return readOnlyText(report.text);
    }
    if (/场景复核|匿名(?:投手经验|经验归纳|复盘)|模型反馈|已向模型提供/u.test(text)) return hiddenReport;
    if (logs && (!Object.hasOwn(view.health, 'knowledgeAccountIds') ||
        coversKnowledge(accounts, room.accountIds) && !text.includes('开场参考'))) return readOnlyText(text);
    const primary = text.split(operator, 1)[0];
    return readOnlyText(history ? primary : primary.split(comparison, 1)[0]);
  };
}

function checkAccounts(job, context) {
  const linked = new Set(context.room.accountIds);
  if (job.input.accountIds.some(id => !linked.has(id))) throw clientError(403, '所选广告户超出本场关联范围。');
  job.linkedIds = linked;
}

function validateLive({room, view: {asOf}}, at) {
  const {startedAt, observedAt} = room;
  if (room.status !== 'LIVING' || room.endedAt !== null || !positive(startedAt) ||
      observedAt > asOf || !fresh(asOf, startedAt, at, freshnessMs)) {
    throw clientError(409, '本场未在播或直播观测已过期。');
  }
  if (!fresh(observedAt, startedAt, at, freshnessMs)) throw new AnalysisDataError('本场直播观测已过期。');
}

function checkData(job, {room, view, linked}) {
  if (room.observedAt < job.observedAt) return pause(job, '本场直播观测时间已回退');
  job.observedAt = room.observedAt;
  if (view.health.throttled) return pause(job, centerIssues.get(429));
  const issue = managedDataIssue({accounts: linked}, job.input);
  if (issue === 'limited') return pause(job, '巨量报表正在限流');
  if (issue === 'retrying') return pause(job, '巨量报表暂时未能读取');
  const selected = new Set(job.input.accountIds);
  const incomplete = linked.some(row => {
    if (!selected.has(row.accountId)) return false;
    if (managedDetailConflict(row) || row.detail?.truncated) return true;
    const missingDaily = row.costAt === null && (row.costQueriedAt || !row.detail && !row.detailOmitted);
    return row.stale && !missingDaily;
  });
  if (issue || incomplete) pause(job, '巨量广告明细暂不完整');
}

function createStore(db, scope) {
  const vault = adviceStorage(scope);
  db.exec(`
    PRAGMA busy_timeout=1000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS personal_goals (
      anchor TEXT PRIMARY KEY, targetCostFen INTEGER NOT NULL, targetOrders INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS personal_goal_scope (
      anchor TEXT PRIMARY KEY REFERENCES personal_goals(anchor) ON DELETE CASCADE, binding TEXT NOT NULL, savedAt INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS personal_rounds (
      room TEXT PRIMARY KEY, at INTEGER NOT NULL, access TEXT, nextAt INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS personal_history (
      access TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, orderCount INTEGER, sessionSpendFen INTEGER,
      partial INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(access, at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS personal_advice (
      access TEXT NOT NULL, at INTEGER NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(access, at)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS personal_advice_cleanup AFTER DELETE ON personal_history
    BEGIN
      DELETE FROM personal_advice WHERE access=OLD.access AND at=OLD.at;
    END;
    CREATE TRIGGER IF NOT EXISTS personal_history_limit AFTER INSERT ON personal_history
    BEGIN
      DELETE FROM personal_history WHERE access=NEW.access AND at <= (
        SELECT at FROM personal_history WHERE access=NEW.access ORDER BY at DESC LIMIT 1 OFFSET 60
      );
    END;
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('personal_history') WHERE name='paidCount'").get()) {
    db.exec('ALTER TABLE personal_history ADD COLUMN paidCount INTEGER');
  }
  const goal = db.prepare('SELECT targetCostFen,targetOrders FROM personal_goals WHERE anchor=?');
  const save = db.prepare('INSERT OR REPLACE INTO personal_goals VALUES (?,?,?)');
  const saveScope = db.prepare('INSERT OR REPLACE INTO personal_goal_scope VALUES (?,?,?)');
  const scoped = db.prepare(`SELECT targetCostFen,targetOrders,binding,savedAt FROM personal_goals
    JOIN personal_goal_scope USING(anchor) WHERE anchor=?`);
  const history = db.prepare(`SELECT at,text,orderCount,paidCount,sessionSpendFen,partial,payload FROM personal_history
    LEFT JOIN personal_advice USING(access,at) WHERE access=? ORDER BY at DESC LIMIT 60`);
  const previous = db.prepare('SELECT fingerprint FROM personal_history WHERE access=? ORDER BY at DESC LIMIT 1');
  const remove = db.prepare('DELETE FROM personal_history WHERE access=?');
  const invalidate = db.prepare('UPDATE personal_rounds SET access=NULL WHERE room=? AND access=?');
  const last = db.prepare('SELECT nextAt FROM personal_rounds WHERE room=?');
  const claim = db.prepare(`INSERT INTO personal_rounds VALUES(?,?,?,?) ON CONFLICT(room)
    DO UPDATE SET at=excluded.at,access=excluded.access,nextAt=excluded.nextAt WHERE nextAt<=excluded.at`);
  const release = db.prepare('DELETE FROM personal_rounds WHERE room=? AND at=?');
  const defer = db.prepare('UPDATE personal_rounds SET nextAt=max(nextAt,?) WHERE room=? AND at=?');
  const append = db.prepare(`INSERT INTO personal_history(access,at,text,orderCount,sessionSpendFen,partial,fingerprint,paidCount)
    SELECT access,at,?,NULL,?,?,?,? FROM personal_rounds
    WHERE room=? AND at=? AND access=?`);
  const saveAdvice = db.prepare(`INSERT INTO personal_advice
    SELECT access,at,? FROM personal_history WHERE access=? AND at=?`);

  function transaction(write) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    save(anchor, body, binding, at) {
      transaction(() => {
        save.run(anchor, body.targetCostFen, body.targetOrders);
        if (binding) saveScope.run(anchor, binding, at);
      });
    },
    scoped: anchor => scoped.get(anchor),
    goal(anchor) {
      const row = goal.get(anchor);
      return row ? {...row} : null;
    },
    history(context) {
      const {access} = context;
      const readable = readableReport(context);
      const missingAdvice = [];
      const records = history.all(access).map(({payload, ...row}) => {
        row.partial = !!row.partial;
        if (row.paidCount !== null) Object.assign(row, {source: 'ad', scope: 'room'});
        let detail;
        try { if (payload !== null) detail = vault.open(access, row.at, payload); }
        catch { throw clientError(409, '本场逐条建议未通过本机校验。'); }
        row.text = readable(row.text, detail);
        if (!detail) return row;
        if (detail.goal) row.goal = detail.goal;
        if (row.text === hiddenReport || !detail.advice) return row;
        const advice = detail.advice.map(readOnlyAdvice);
        if (detail.textOnly) missingAdvice.push({at: row.at, advice});
        else row.advice = advice;
        return row;
      });
      return {records, ...(missingAdvice.length && {missingAdvice})};
    },
    clear(room, access) {
      transaction(() => {
        invalidate.run(room, access);
        remove.run(access);
      });
    },
    due: (room, at) => Math.max(at, last.get(room)?.nextAt ?? at),
    unchanged: (access, fingerprint) => previous.get(access)?.fingerprint === fingerprint,
    claim: (room, access, at) => claim.run(room, at, access, at + intervalMs).changes === 1,
    release: (room, at) => release.run(room, at),
    defer: (room, at, nextAt) => defer.run(nextAt, room, at),
    append(room, access, {at, orderAnalysis, sessionSpendFen, partial}, text, fingerprint, detail) {
      const paidCount = orderAnalysis?.source === 'ad' && orderAnalysis.scope === 'room' &&
        orderAnalysis.spendFen === sessionSpendFen ? orderAnalysis.count : null;
      const payload = detail && vault.seal(access, at, detail);
      return transaction(() => {
        if (!append.run(text, sessionSpendFen, Number(partial), fingerprint, paidCount, room, at, access).changes) return false;
        if (payload) saveAdvice.run(payload, access, at);
        return true;
      });
    },
  };
}

const canUseHistory = job => job.state === 'running' && !!job.history && !job.history.access.aborted;

function monitor(job) {
  if (!job) return null;
  const {state, nextAt, expiresAt, lastFailure} = job;
  const message = lastFailure && state === 'running' ? lastFailure + '。' + job.message : job.message;
  return {state, ...(job.waiting && {waiting: true}), ...(job.needsConfirmation && {needsConfirmation: true}),
    ...(canUseHistory(job) && {history: true, ...(job.crossAccount && {crossAccount: true})}),
    nextAt: expiresAt === null || nextAt < expiresAt ? nextAt : null, expiresAt, message};
}

function finish(job, state, message) {
  if (job?.state !== 'running') return;
  job.state = state;
  job.waiting = false;
  job.needsConfirmation = state === 'error' || job.needsConfirmation;
  job.message = message;
  job.nextAt = null;
  job.input = null;
  job.linkedIds = null;
  job.history = null;
  if (!job.needsConfirmation) job.selection = null;
  clearTimeout(job.timer);
  job.controller.abort();
}

function expire(job) {
  if (job.state !== 'running') return;
  job.needsConfirmation = true;
  finish(job, 'stopped', '本场只读分析已到期。');
}

function checkTime(job, at) {
  if (job?.state !== 'running') return;
  if (!positive(at) || at < job.at || at > maxTime) return finish(job, 'error', '本机时间异常，已停止只读分析。');
  job.at = at;
  if (job.expiresAt === null) return;
  const remaining = job.expiresAt - at;
  if (remaining <= 0) return expire(job);
  if (!job.timer && remaining <= maxTimerMs) job.timer = setTimeout(expire, remaining, job).unref();
}

const centerIssues = new Map([
  [401, '企业甲中心设备授权无效或已过期'],
  [403, '企业甲中心无法核实当前设备授权或广告户可见范围'],
  [409, '企业甲中心授权目录暂不可用或场次状态无法核实'],
  [429, '企业甲中心已限流'],
  [502, '无法读取企业甲中心的场次和授权数据'],
  [503, '企业甲中心暂不可用'],
  [504, '读取企业甲中心数据超时'],
]);

function centerError(status) {
  const code = centerIssues.has(status) ? status : 502;
  return Object.assign(clientError(code, centerIssues.get(code) + '。'), {center: true});
}

function pause(job, reason) {
  job.waiting = true;
  job.message = reason + '，已暂停只读分析。本场授权有效时，数据恢复后按原间隔自动继续。';
  if (job.nextAt <= job.at) job.nextAt = job.at + intervalMs;
  job.attempt?.abort();
}

function waitForData(job, error) {
  if (!job.access || job.state !== 'running') return false;
  const reason = error instanceof AnalysisDataError ? '本场数据暂不完整或已过期' :
    error?.center && [409, 429, 502, 503, 504].includes(error.status) && centerIssues.get(error.status);
  if (!reason) return false;
  pause(job, reason);
  return true;
}

function failure(error) {
  const chat = analysisFailure(error);
  if (chat) return chat.message + '，已停止只读分析。';
  const status = error?.status;
  if (error?.center && centerIssues.has(status)) return centerIssues.get(status) + '，已停止只读分析。';
  if (error?.code === 'ERR_SQLITE_ERROR') return '本机分析记录读写失败，已停止只读分析。';
  if (status === 429) return '已触发分析额度或频率限制，已停止只读分析。';
  if (status === 401 || status === 403) return '设备授权或关联广告户归属已变化，已停止只读分析。';
  if (status === 409) return '本场在播状态或分析依据未通过核验，已停止只读分析。';
  if (status === 504) return '本机分析超时，已停止只读分析。';
  return '本轮分析结果无法核实，已停止只读分析。';
}

const personalKey = scope => values => createHmac('sha256', scope).update(JSON.stringify(values)).digest('hex');

export function personalActivity(db, scope, view, roomId, at) {
  const context = visibleRoom(directory(view, at), roomId, personalKey(scope));
  const {access, room} = context;
  if (!positive(room.startedAt) || room.startedAt > view.asOf) return [];
  const readable = readableReport(context);
  const vault = adviceStorage(scope);
  const advice = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_advice'").get();
  const join = advice ? 'LEFT JOIN personal_advice USING(access,at)' : '';
  return db.prepare(`SELECT at,text,${advice ? 'payload' : 'NULL AS payload'} FROM personal_history ${join}
    WHERE access=? AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 60`)
    .all(access, room.startedAt, at).map(row => {
      const detail = row.text === hiddenReport && row.payload ? vault.open(access, row.at, row.payload) : null;
      const text = readable(row.text, detail);
      return {id: 'personal-' + row.at, at: row.at, recordedAt: row.at, accountId: null, kind: 'analysis', periodic: true,
        action: 'observe', phase: 'observed', reason: text.length > 500 ? text.slice(0, 499).toWellFormed() + '…' : text};
    });
}

export function createPersonal({db, now, scope, readState, submitAnalysis, lifetime, canConfirmGoal, authorizeHistory}) {
  if (typeof scope !== 'string' || !scope.trim()) throw clientError(503, '本机设备范围缺失。');
  const key = personalKey(scope);
  const store = createStore(db, scope);
  const jobs = new Map();
  const local = new AbortController();
  const calls = new Set();
  let active, closing, checking, nextCheck = 0;

  function goalBinding(room, goal, at) {
    return key(['orgalpha', 'ad', 'room', 'goal', room.learningKey ?? room.anchorId, room.awemeId, [...room.accountIds].sort(), goal.targetCostFen, goal.targetOrders, at]);
  }

  function savedBinding({room, view}, goal, at) {
    if (!knowledgeRole(view)?.local || room.orderAnalysis?.source !== 'ad' || room.orderAnalysis.scope !== 'room' ||
        room.status !== 'LIVING' || room.endedAt !== null || room.corrected) return null;
    try {
      const current = learningDirectory(view, at);
      const paired = current.paired(room);
      if (current.permits(room) && paired && !paired.unmatchedSpendFen && paired.orderCount === room.orderAnalysis.count) {
        return goalBinding(room, goal, at);
      }
    } catch (error) { if (error.status !== 409) throw error; }
    return null;
  }

  function goalFor(room) {
    if (!isAccountId(room.anchorId) || !isAccountList(room.accountIds) || room.orderAnalysis?.source !== 'ad' ||
        room.orderAnalysis.scope !== 'room' || room.learningKey != null && !isFingerprint(room.learningKey)) return null;
    const goal = store.scoped(key(['anchor', room.anchorId, room.awemeId]));
    if (!goal || !positive(goal.savedAt) || goal.savedAt >= room.startedAt ||
        goal.binding !== goalBinding(room, goal, goal.savedAt)) return null;
    return {targetCostFen: goal.targetCostFen, targetOrders: goal.targetOrders, savedAt: goal.savedAt};
  }

  function running(except) {
    return [...jobs.values()].filter(job => job !== except && job.state === 'running');
  }

  function fail(watching, error, accountId) {
    const at = now();
    for (const job of watching) {
      if (job.state !== 'running') continue;
      if (accountId && !job.input.accountIds.includes(accountId) &&
          !(error.status === 403 && job.linkedIds?.has(accountId))) continue;
      checkTime(job, at);
      if (!waitForData(job, error)) finish(job, 'error', failure(error));
    }
  }

  function observeError(watching, error, detail) {
    if (!centerIssues.has(error?.status)) return;
    const accountId = error.status !== 401 && isAccountId(detail) ? detail : null;
    fail(watching, centerError(error.status), accountId);
  }

  function verify(job, context, at) {
    checkTime(job, at);
    if (job.state !== 'running') return;
    const access = job.access ?? job.pendingAccess;
    if (access && access !== context.access) return finish(job, 'error', '场次身份或关联广告户已变化，已停止只读分析。');
    if (!access) {
      checkAccounts(job, context);
      job.pendingAccess = context.access;
    }
    const {status, startedAt, endedAt} = context.room;
    if (status === 'END' || status === 'LIVING' && positive(endedAt) && endedAt > startedAt && endedAt <= context.view.asOf) {
      return finish(job, 'stopped', '本场已下播，已停止只读分析。');
    }
    validateLive(context, at);
    if (job.access) checkData(job, context);
  }

  function verifyRooms(watching, index, at) {
    for (const job of watching) {
      if (job.state !== 'running') continue;
      try { verify(job, visibleRoom(index, job.input.roomId, key), at); }
      catch (error) { fail([job], error); }
    }
  }

  function observe() {
    const watching = running();
    if (!watching.length) return;
    return (view, error, detail) => {
      if (error) return observeError(watching, error, detail);
      const at = now();
      try { verifyRooms(watching, directory(view, at), at); }
      catch (error) { fail(watching, centerError(error?.status)); }
    };
  }

  async function read(roomId, signal, except, detail) {
    signal.throwIfAborted();
    if (!detail) nextCheck = now() + checkIntervalMs;
    const watching = running(except);
    let index, view;
    try {
      view = await readState(detail?.id ?? 'summary', signal, detail?.budget);
      signal.throwIfAborted();
      index = directory(view, now());
    } catch (error) {
      signal.throwIfAborted();
      if (detail && error?.status === 413) throw error;
      const issue = centerError(error?.status);
      if (detail && !view) observeError(watching, issue, detail.id);
      else fail(watching, issue);
      throw issue;
    }
    verifyRooms(watching, index, now());
    signal.throwIfAborted();
    return roomId === null ? null : visibleRoom(index, roomId, key);
  }

  async function prepare(job, initial, attempt) {
    const {input, access, room} = job;
    const signal = initial ? AbortSignal.any([initial.signal, attempt]) : attempt;
    const context = initial?.context ?? await read(input.roomId, signal, job);
    if (!initial) verify(job, context, now());
    signal.throwIfAborted();
    job.waiting = false;
    const at = job.at;
    if (!store.claim(room, access, at)) {
      job.nextAt = store.due(room, at);
      job.message = '同一场次的分析须至少间隔 120 秒。';
      return;
    }
    job.nextAt = at + intervalMs;
    job.message = '正在核对本场数据和广告明细。';
    const evidence = await collectAnalysis(async (id, active, budget) => {
      if (initial) initial.context = null;
      const current = await read(input.roomId, active, job, {id, budget});
      if (initial) initial.context = current;
      verify(job, current, now());
      active.throwIfAborted();
      return current.view;
    }, input, signal, now, context.view);
    checkTime(job, now());
    signal.throwIfAborted();
    const accounts = canUseHistory(job) && knowledgeAccounts(context.view);
    const fingerprint = key([access, input.model, input.goal, input.accountIds, canUseHistory(job),
      canUseHistory(job) && job.crossAccount, evidence.sample, evidence.references, ...(accounts ? [[...accounts]] : [])]);
    if (job.fingerprint === fingerprint || store.unchanged(access, fingerprint)) {
      store.release(room, at);
      job.message = '本场指标未变化，本轮未提交分析。';
      return;
    }
    job.message = '正在进行只读分析。';
    return {evidence, fingerprint, before: {at, ...evidence.sample}};
  }

  async function round(job, {evidence, fingerprint, before}, signal) {
    const {input, access, room} = job;
    checkTime(job, now());
    signal.throwIfAborted();
    let result, issue;
    try {
      if (job.history?.identity !== evidence.roomIdentity) job.history = null;
      result = await submitAnalysis({...input, accountIds: [...input.accountIds], ...(canUseHistory(job) && {history: true, ...(job.crossAccount && {crossAccount: true})})}, signal, evidence);
    } catch (error) {
      checkTime(job, now());
      signal.throwIfAborted();
      issue = analysisFailure(error);
      if (!issue && error instanceof Error && error.status === 429 && Object.hasOwn(error, 'localRetryMs') &&
          positive(error.localRetryMs) && error.localRetryMs <= analysisCooldownMs) {
        // 只有本机分析服务在提交前明确拒绝的请求可以释放本次预留。
        store.release(room, before.at);
        job.nextAt = job.at + error.localRetryMs;
        job.message = '正在本机排队，尚未提交分析。到时将重新核实本场授权和数据。';
        return;
      }
      if (!issue && !error?.center && error?.status === 409 && !(error instanceof AnalysisDataError)) await read(input.roomId, signal);
      if (!issue?.recoverable) throw error;
    }
    checkTime(job, now());
    signal.throwIfAborted();
    // 共享分析服务从上一次完成时起限制同一请求一分钟。
    const available = job.at + analysisCooldownMs;
    if (available > job.nextAt) {
      store.defer(room, before.at, available);
      job.nextAt = available;
    }
    const latest = await read(input.roomId, signal);
    signal.throwIfAborted();
    if (issue) {
      if (job.lastFailure) return finish(job, 'error', issue.message + '。连续两次分析失败，已停止只读分析。');
      job.fingerprint = fingerprint;
      job.lastFailure = issue.message;
      job.message = '本轮未保存结果，等待本场指标更新后再分析。';
      return;
    }
    if (typeof result?.text !== 'string' || JSON.stringify(result.references) !== JSON.stringify(evidence.references)) {
      throw clientError(409, '分析回执与本场观测不一致。');
    }
    const accountIds = result.referenceAccounts?.(latest.view);
    const text = result.text.split(/(\n\n(?:开场参考|历史复核|投手经验) · )/u)
      .map((part, index) => index % 2 ? part : evidence.redact(part)).join('');
    if (!text) throw clientError(502, '本轮未获得分析正文。');
    const bounded = text.length <= 4000 ? text : text.slice(0, 3999).trimEnd().toWellFormed() + '…';
    const advice = result.advice?.map(({alias, action, reason, recheck, missing, basis}, index) => {
      const reference = evidence.references[index];
      if (reference?.alias !== alias) throw clientError(409, '逐条建议与本轮广告不一致。');
      const facts = evidence.wording.facts(reference);
      return readOnlyAdvice({...reference, action, reason, recheck, missing, facts, ...(basis && {basis})});
    });
    const detail = (advice || accountIds) && {advice, textOnly: result.textOnly === true, goal: roundGoal(input.goal),
      ...(accountIds && {referenceReport: {accountIds, local: knowledgeRole(latest.view).local, text: bounded}})};
    checkTime(job, now());
    signal.throwIfAborted();
    job.fingerprint = fingerprint;
    job.lastFailure = null;
    job.message = store.append(room, access, before, accountIds ? hiddenReport : bounded, fingerprint, detail)
      ? '已保存本轮只读分析。' : '本场记录已清空，本轮结果已丢弃。';
  }

  function schedule(initialJob, context) {
    const at = now();
    let next;
    for (const job of jobs.values()) {
      checkTime(job, at);
      if (active || job.state !== 'running' || !job.access || job.nextAt > at) continue;
      if (!next || job.nextAt < next.nextAt) next = job;
    }
    if (!next) return;
    next.attempt = new AbortController();
    const signal = AbortSignal.any([next.controller.signal, next.attempt.signal]);
    const prepared = prepare(next, next === initialJob ? context : null, signal).catch(error => {
      if (signal.aborted && next.waiting) return;
      if (!waitForData(next, error)) throw error;
    });
    active = prepared.then(data => data && round(next, data, signal)).catch(error => {
      if (next.state !== 'running' || signal.aborted) return;
      if (error?.status === 429 && !error.center) fail(jobs.values(), error);
      else fail([next], error);
    }).finally(() => {
      next.attempt = null;
      active = null;
      schedule(null, null);
    });
    if (next === initialJob) return prepared;
  }

  function response(roomId, context, job) {
    return {ok: true, roomId, goal: context ? store.goal(context.anchor) : null,
      monitor: monitor(job), ...(context ? store.history(context) : {records: []})};
  }

  async function start({roomId, accountIds, goal, model, at, expiresAt, history, crossAccount}, room, caller) {
    if (jobs.get(roomId)?.state === 'running') throw clientError(409, '本场正在进行只读分析，请先停止当前分析。');
    const job = {room, at, crossAccount: history === true && crossAccount === true, controller: new AbortController(), input: {roomId, accountIds, goal, model},
      state: 'running', nextAt: null, expiresAt, message: '等待本机只读分析。'};
    jobs.set(roomId, job);
    checkTime(job, at);
    const signal = AbortSignal.any([caller, job.controller.signal]);
    try {
      const context = await read(roomId, signal, job);
      checkTime(job, now());
      signal.throwIfAborted();
      if (job.pendingAccess && job.pendingAccess !== context.access) throw clientError(409, '场次身份或关联广告户已变化。');
      validateLive(context, job.at);
      checkAccounts(job, context);
      const redact = analysisRedactor(context.room, context.linked, [], []);
      if (redact(goal) !== goal) throw clientError(400, '经营目标中请勿填写身份信息、网址或凭据。');
      if (history) job.history = authorizeHistory?.(context.view, job.input);
      job.nextAt = store.due(room, job.at);
      job.access = context.access;
      const {anchorId, awemeId, startedAt, accountIds: linked} = context.room;
      job.selection = {anchorId, awemeId, startedAt, accountIds: [...linked]};
      checkData(job, context);
      const initial = {context, signal};
      await schedule(job, initial);
      signal.throwIfAborted();
      return response(roomId, initial.context, job);
    } catch (error) {
      finish(job, 'error', failure(error));
      if (jobs.get(roomId) === job && (!job.access || job.state !== 'stopped')) jobs.delete(roomId);
      if (error?.name === 'AbortError') throw clientError(409, '本次只读分析已取消。');
      throw error;
    }
  }

  async function handleRequest(body, signal) {
    signal.throwIfAborted();
    const input = request(body, now());
    const {action, roomId} = input;
    const job = jobs.get(roomId);
    checkTime(job, now());
    if (action === 'stop') {
      finish(job, 'stopped', '已停止本场只读分析。');
      return response(roomId, null, job);
    }
    const room = key(['room', roomId]);
    if (action === 'start') return start(input, room, signal);
    const context = await read(roomId, signal);
    signal.throwIfAborted();
    if (action === 'save') {
      const at = now();
      store.save(context.anchor, input, savedBinding(context, input, at), at);
    }
    if (action === 'clear') store.clear(room, context.access);
    const result = response(roomId, context, job?.access === context.access ? job : null);
    if (action !== 'save' && result.goal && canConfirmGoal?.(context.room)) result.canConfirmGoal = true;
    return result;
  }

  function tick() {
    schedule(null, null);
    if (checking || now() < nextCheck || ![...jobs.values()].some(job => job.state === 'running' && job.access)) return;
    checking = read(null, local.signal).catch(() => {}).finally(() => { checking = null; });
  }

  const timer = setInterval(tick, 500);
  timer.unref();

  function roomSelection(roomId) {
    const job = jobs.get(roomId);
    checkTime(job, now());
    return job?.selection ? structuredClone(job.selection) : null;
  }

  function periodic(roomId) {
    const job = jobs.get(roomId);
    checkTime(job, now());
    if (!job?.access || job.state !== 'running') return null;
    return {expiresAt: job.expiresAt, ...(job.waiting && {waiting: true}), history: canUseHistory(job),
      ...(canUseHistory(job) && job.crossAccount && {crossAccount: true})};
  }

  function activeRooms(view) {
    const rooms = [];
    if (view !== undefined) observe()?.(view);
    const at = now();
    for (const job of jobs.values()) {
      checkTime(job, at);
      if (job.state !== 'running' || !job.access) continue;
      rooms.push({roomId: job.input.roomId, accountIds: [...job.input.accountIds], expiresAt: job.expiresAt,
        ...(job.waiting && {waiting: true})});
    }
    return rooms;
  }

  async function dispatch(body, caller) {
    if (local.signal.aborted) throw clientError(503, '本机个人设置服务已关闭。');
    const call = handleRequest(body, AbortSignal.any([local.signal, caller]));
    calls.add(call);
    try { return await call; }
    finally { calls.delete(call); }
  }

  function close() {
    if (closing) return closing;
    clearInterval(timer);
    lifetime.removeEventListener('abort', close);
    local.abort();
    for (const job of jobs.values()) finish(job, 'stopped', '工作台已关闭。');
    jobs.clear();
    closing = Promise.allSettled([active, checking, ...calls]).then(() => {});
    return closing;
  }

  if (lifetime.aborted) close();
  else lifetime.addEventListener('abort', close, {once: true});
  return {dispatch, goalFor, roomSelection, activeRooms, periodic, observe, close};
}
