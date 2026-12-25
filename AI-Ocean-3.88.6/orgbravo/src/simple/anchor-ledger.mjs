import {randomUUID} from 'node:crypto';
import {companies} from '../dashboard/company-accounts.mjs';
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {adSwitchIdField} from '../observation/ad-switches.mjs';
import {basicReportTopics} from '../observation/api-daily.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {withinApiScope} from './modes.mjs';
import {createSpendIdleMonitor, spendIdleSchema} from './spend-idle.mjs';
import {parseOfficialAnchorIdentity} from './official-live-rooms.mjs';
import {withinBrowserScope} from './switch-observation.mjs';
import {todayRoomAliases} from './today-live-room-binding.mjs';
import {managedLedgerSpend} from './managed-evidence.mjs';

const api = 'oceanengine-api';
const browser = 'oceanengine-browser';
const editions = ['standard', 'marketing'];
const editionAliases = new Map([['zhiqing', 'standard'], ['智擎版', 'standard'],
  ['legacy', 'marketing'], ['旧版', 'marketing'], ['标准版', 'marketing']]);
const statDay = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const dayMs = 86_400_000;
const maxDays = 31;
const maxPointsPerDay = 20_000;
const maxRows = 20_000;
const detailByteLimit = 16 * 1024 * 1024;
const detailAdLimit = 256;
const detailPointLimit = 20_000;
const scanCacheLimit = 16_384; // One 31-day window for 128 accounts, two editions and two sources.
const historyCacheLimit = 16_384; // Weighted by retained bindings and edition summaries.
const defaultHistoryLimit = 5;
const failure = (status, message) => Object.assign(new Error(message), {status});
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isTime = value => isCount(value) && value < 253_402_185_600_000;
const isId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const isRequestId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
const accountKey = ({company, accountId}) => `${company}/${accountId}`;
const streamKey = (bindingId, edition, kind, date) => `${bindingId}/${edition}/${kind}/${date}`;
const stamp = at => statDay.format(at);
const midnight = at => Date.parse(`${stamp(at)}T00:00:00+08:00`);
const sourceOf = kind => kind.startsWith('browser') ? browser : api;
const delta = (left, right) => left !== null && right !== null && right >= left ? right - left : null;
const reportDimension = edition => JSON.stringify([edition === 'standard' ? 'STD_BASIC_DATA' : 'BASIC_DATA', adSwitchIdField(edition)]);
const gapLabels = {
  unobserved_boundary: '所列数字只覆盖场内已有可比读数的时段',
  missing_comparable_counters: '部分广告户或版本缺少可比消耗、归因付费读数',
  missing_spend: '部分广告户或版本缺少可比消耗读数',
  filtered_spend_list: '浏览器消耗小计仅覆盖达到消耗门槛的广告',
  filtered_browser_list: '浏览器归因与消耗小计仅覆盖达到消耗门槛的广告',
  unassigned_paid: '同户当天有前场，部分归因付费回传无法核实归属',
  counter_rollback: '平台累计值发生回退，回退后的变化待核',
  conflicting_observation: '同一观测时间的平台读数不一致',
  observation_gap: '相邻采集间隔过长或采集时间无法对齐',
  unmatched_spend_counters: '部分时段消耗读数或广告范围不一致',
  unmatched_paid_counters: '部分时段缺少可比的归因付费读数',
  partial_binding: '部分场次时段未建立广告户绑定',
  conflicting_live_boundary: '平台返回的场次时间不一致，场次归属待核',
  observation_limit: '该时段读数超过单次可统计范围',
  detail_limit: '本次明细已达到读取上限，可按广告查询区间',
  day_limit: '默认汇总最近 31 个北京时间统计日',
  counter_limit: '累计指标超出精确整数范围',
};

function fixedText(value, maxLength, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength || /[\p{Cc}]/u.test(value)) {
    throw failure(400, `${label}无效`);
  }
  return value.trim();
}

function accountList(accounts) {
  if (!Array.isArray(accounts) || accounts.length > 128) throw failure(400, '账户列表无效或超过 128 户');
  const seen = new Set();
  return accounts.map(account => {
    if (!companies.includes(account?.company) || !isId(account?.accountId)) throw failure(400, '请选择企业和完整广告户号');
    const {company, accountId} = account;
    if (seen.has(accountId)) throw failure(400, '主播绑定中存在重复的广告户号');
    seen.add(accountId);
    return {company, accountId};
  });
}

function openingList(opening, accounts) {
  const seen = new Set();
  const bound = new Set(accounts.map(accountKey));
  if (!Array.isArray(opening) || opening.length > accounts.length) throw failure(400, '开场智擎项目清单无效');
  return opening.map(entry => {
    if (!entry || !bound.has(accountKey(entry)) || seen.has(accountKey(entry)) ||
        !Array.isArray(entry.projectIds) || entry.projectIds.length > maxRows ||
        !entry.projectIds.every(isId) || new Set(entry.projectIds).size !== entry.projectIds.length) {
      throw failure(400, '开场智擎项目必须来自当前绑定户并使用完整项目 ID');
    }
    const {company, accountId, projectIds} = entry;
    seen.add(accountKey(entry));
    return {company, accountId, projectIds: [...projectIds]};
  });
}

function pageSize(limit, fallback, max, minimum = 1) {
  if (limit === undefined) return fallback;
  if (!isCount(limit) || limit < minimum || limit > max) throw failure(400, '查询条数无效');
  return limit;
}

function sumKnown(values) {
  let total = null;
  for (const value of values) {
    if (value !== null) total = (total ?? 0) + value;
  }
  return isCount(total) ? total : null;
}

const tableSchema = `
  CREATE TABLE IF NOT EXISTS anchors (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
    platform_anchor_id TEXT UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS anchor_creations (
    request_id TEXT PRIMARY KEY NOT NULL, anchor_id TEXT NOT NULL UNIQUE REFERENCES anchors(id),
    payload TEXT NOT NULL CHECK(json_valid(payload))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS anchor_room_edits (
    anchor_id TEXT NOT NULL REFERENCES anchors(id), revision INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(anchor_id, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS anchor_bindings (
    seq INTEGER PRIMARY KEY, anchor_id TEXT NOT NULL REFERENCES anchors(id),
    company TEXT NOT NULL CHECK(company IN ('orgalpha','orgbravo')), account_id TEXT NOT NULL,
    bound_at INTEGER NOT NULL, unbound_at INTEGER CHECK(unbound_at>=bound_at),
    previously_bound INTEGER NOT NULL CHECK(previously_bound IN (0,1))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_anchor_per_account ON anchor_bindings(account_id) WHERE unbound_at IS NULL;
  CREATE INDEX IF NOT EXISTS binding_by_account ON anchor_bindings(account_id,company,bound_at DESC,seq DESC);
  CREATE INDEX IF NOT EXISTS anchor_current_bindings ON anchor_bindings(anchor_id,seq) WHERE unbound_at IS NULL;
  CREATE TABLE IF NOT EXISTS anchor_sessions (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, anchor_id TEXT NOT NULL REFERENCES anchors(id),
    started_at INTEGER NOT NULL, ended_at INTEGER CHECK(ended_at>=started_at),
    start_revision INTEGER NOT NULL, end_revision INTEGER, manual_ended_at INTEGER,
    platform_session_id TEXT UNIQUE, opening_projects TEXT NOT NULL CHECK(json_valid(opening_projects)),
    platform_end INTEGER NOT NULL DEFAULT 0 CHECK(platform_end IN (0,1)),
    boundary_issue INTEGER NOT NULL DEFAULT 0 CHECK(boundary_issue IN (0,1)),
    UNIQUE(anchor_id,start_revision)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_anchor_session ON anchor_sessions(anchor_id) WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS anchor_sessions_by_time ON anchor_sessions(anchor_id,started_at DESC,seq DESC);
  CREATE INDEX IF NOT EXISTS anchor_sessions_by_end ON anchor_sessions(anchor_id,ended_at,started_at,seq);
  CREATE TABLE IF NOT EXISTS anchor_session_bindings (
    session_id TEXT NOT NULL REFERENCES anchor_sessions(id), binding_id INTEGER NOT NULL REFERENCES anchor_bindings(seq),
    PRIMARY KEY(session_id,binding_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS anchor_sessions_for_binding ON anchor_session_bindings(binding_id,session_id);
  CREATE TABLE IF NOT EXISTS anchor_live_binding_edits (
    binding_id INTEGER PRIMARY KEY REFERENCES anchor_bindings(seq),
    added_in TEXT REFERENCES anchor_sessions(id), removed_in TEXT REFERENCES anchor_sessions(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS anchor_live_additions ON anchor_live_binding_edits(added_in) WHERE added_in IS NOT NULL;
  CREATE INDEX IF NOT EXISTS anchor_live_removals ON anchor_live_binding_edits(removed_in) WHERE removed_in IS NOT NULL;
  CREATE INDEX IF NOT EXISTS anchor_closed_bindings ON anchor_bindings(anchor_id,unbound_at) WHERE unbound_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS anchor_points (
    binding_id INTEGER NOT NULL REFERENCES anchor_bindings(seq),
    edition TEXT NOT NULL CHECK(edition IN ('standard','marketing')),
    kind TEXT NOT NULL CHECK(kind IN ('api-daily','api-ads','browser','browser-read')),
    at INTEGER NOT NULL, stat_date TEXT NOT NULL,
    read_from INTEGER NOT NULL, read_to INTEGER NOT NULL CHECK(read_to>=read_from),
    spend_fen INTEGER, paid INTEGER, rows TEXT CHECK(rows IS NULL OR json_valid(rows)),
    complete INTEGER NOT NULL CHECK(complete IN (0,1)), dimension TEXT,
    conflict INTEGER NOT NULL DEFAULT 0 CHECK(conflict IN (0,1)),
    spend_step INTEGER NOT NULL DEFAULT 0, paid_step INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(binding_id,edition,kind,at)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS anchor_points_day ON anchor_points(binding_id,edition,kind,stat_date,at);
  CREATE INDEX IF NOT EXISTS anchor_point_anomalies ON anchor_points(binding_id,edition,kind,stat_date,at)
    WHERE spend_step<0 OR paid_step<0 OR conflict=1;
  CREATE INDEX IF NOT EXISTS anchor_points_positive_spend ON anchor_points(binding_id,edition,kind,stat_date,at)
    WHERE spend_fen>0 AND conflict=0;
  CREATE INDEX IF NOT EXISTS anchor_points_zero_spend ON anchor_points(binding_id,edition,kind,stat_date,at)
    WHERE spend_fen=0 AND conflict=0;
  CREATE INDEX IF NOT EXISTS anchor_daily_peak ON anchor_points(binding_id,edition,stat_date,spend_fen DESC,at)
    WHERE kind='api-daily' AND conflict=0;
`;

const matchesEdition = (label, edition) => label == null || label === edition || editionAliases.get(label) === edition;

function withinPointScope(frame, value, edition, level) {
  // A version field can also identify the receipt protocol.
  const version = value?.version;
  if (!value || (value.reportEdition !== 'both' && !matchesEdition(value.reportEdition, edition)) ||
      !matchesEdition(value.browserEdition, edition) ||
      (version != null && (editions.includes(version) || editionAliases.has(version)) && !matchesEdition(version, edition)) ||
      (value.day != null && value.day !== frame.statDate) || (value.date != null && value.date !== frame.statDate)) return false;
  const alias = editionAliases.get(value.edition);
  const scope = alias ? {...value, edition: alias} : value;
  if (frame.source === api) return withinApiScope(frame, scope, edition, level);
  return withinBrowserScope(frame, scope, edition) &&
    (scope.startDate == null || scope.startDate === frame.statDate) && (scope.endDate == null || scope.endDate === frame.statDate);
}

// Store only the small counters used by the ledger. Source payloads, material
// tables, connection data and the non-enumerable browser receipt stay outside it.
function entityCounters(rows, frame, edition, {includeAttribution = false, ambiguous = []} = {}) {
  if (!Array.isArray(rows) || rows.length > maxRows || !Array.isArray(ambiguous)) return null;
  const isBrowser = frame.source === browser, level = isBrowser ? undefined : 'ad';
  const excluded = new Set(ambiguous);
  const result = new Map();
  for (const row of rows) {
    if (!isId(row?.id) || row.accountId === null || row.advertiserId === null || row.company === null ||
        row.statDate === null || row.edition === null || (!isBrowser && row.level === null) ||
        !withinPointScope(frame, row, edition, level)) return null;
    if (excluded.has(row.id)) continue;
    if (result.has(row.id) || (isBrowser && row.projectId != null && !isId(row.projectId))) return null;
    result.set(row.id, [row.id, isBrowser ? row.projectId ?? null : null,
      isCount(row.spendFen) ? row.spendFen : null, includeAttribution && isCount(row.paid) ? row.paid : null]);
  }
  return [...result.values()].sort(([left], [right]) => left < right ? -1 : Number(left > right));
}

function validFrame(frame, now) {
  return frame && [api, browser].includes(frame.source) && companies.includes(frame.company) && isId(frame.accountId) &&
    isTime(frame.sampledAt) && isTime(frame.completedAt) && frame.sampledAt <= frame.completedAt && frame.completedAt <= now &&
    frame.statDate === stamp(frame.sampledAt);
}

function capturePoints(frame, binding, includeAttribution) {
  // The caller still records this failed receipt in the idle monitor.
  if (frame.collectionStatus === 'error') return [];
  const points = [];
  for (const edition of editions) {
    if (!withinPointScope(frame, frame, edition)) continue;
    const inFrame = at => isTime(at) && frame.sampledAt <= at && at <= frame.completedAt && stamp(at) === frame.statDate;
    function add(kind, at, readTo, values) {
      if (!inFrame(readTo) || !isTime(at) || at > readTo || stamp(at) !== frame.statDate) return;
      const readFrom = Math.min(at, frame.sampledAt);
      if (readFrom < binding.boundAt) return;
      points.push({edition, kind, at, readFrom, readTo, statDate: frame.statDate,
        spend: null, paid: null, rows: null, complete: 1, dimension: null, ...values});
    }
    if (frame.source === api) {
      const group = frame.editionReports?.[edition];
      if (!withinPointScope(frame, group, edition) || group.status === 'error') continue;
      const totals = group.totals, topic = basicReportTopics[edition];
      const dailyAt = group.dailyReadAt ?? frame.completedAt;
      if (!group.errors?.daily && isCount(totals?.spendFen) && withinPointScope(frame, totals, edition) &&
          (group.dailyDataTopic == null || group.dailyDataTopic === topic) && (totals.dataTopic == null || totals.dataTopic === topic)) {
        add('api-daily', dailyAt, dailyAt, {spend: totals.spendFen});
      }
      const ad = group.apiReports?.ad;
      if (!withinPointScope(frame, ad, edition, 'ad') || typeof ad.idField !== 'string' || ad.idField.length > 96 ||
          typeof ad.dataTopic !== 'string' || ad.dataTopic.length > 96) continue;
      const rows = entityCounters(ad.rows, frame, edition, {ambiguous: ad.ambiguousIds});
      if (!rows) continue;
      const at = group.adReadAt ?? frame.completedAt;
      add('api-ads', at, at, {rows: JSON.stringify(rows), dimension: JSON.stringify([ad.dataTopic, ad.idField]),
        complete: Number(ad.complete === true && !group.errors?.ad && rows.length === ad.total)});
      continue;
    }
    const group = frame.browserEditions?.[edition];
    if (!withinPointScope(frame, group, edition) || !['ok', 'partial', 'empty'].includes(group.status) || group.statDate === null ||
        (edition === 'marketing' && ['mismatch', 'incomplete'].includes(group.listReconciliation))) continue;
    const rows = entityCounters(group.projects, frame, edition, {includeAttribution});
    if (!rows || rows.length !== group.projectCount || (rows.length === 0 && group.status !== 'empty')) continue;
    const minimum = group.spendFilterMinFen ?? 0;
    if (!isCount(minimum) || (minimum && rows.some(row => row[2] === null || row[2] < minimum))) continue;
    const coverage = {complete: minimum ? 0 : 1, dimension: minimum ? String(minimum) : null};
    const sum = field => {
      if (!rows.length) return minimum ? null : 0;
      return rows.every(row => row[field] !== null) ? sumKnown(rows.map(row => row[field])) : null;
    };
    const spending = sum(2);
    const payments = sum(3);
    const spend = spending === group.spendFen || (spending === 0 && !rows.length && group.spendFen == null) ? spending : null;
    const paid = !includeAttribution ? null : payments === group.paid || (payments === 0 && !rows.length && group.paid == null) ? payments : null;
    const capturedAt = group.capturedAt ?? frame.completedAt;
    if (group.platformAt === null || group.platformAt === undefined) {
      if (spend !== null) add('browser-read', capturedAt, capturedAt, {spend, ...coverage});
    } else {
      add('browser', group.platformAt, capturedAt, {spend, paid, rows: JSON.stringify(rows), ...coverage});
    }
  }
  return points;
}

// A project set change leaves an interval unmatched. A counter rollback on a
// project that remains visible also invalidates the remaining day for that metric.
function counterSteps(previous, current) {
  if (!previous || previous.conflict || current.conflict || previous.dimension !== current.dimension) return [0, 0];
  if (current.kind === 'api-daily') return [current.spend_fen >= previous.spend_fen ? 1 : -1, 0];
  const old = new Map(JSON.parse(previous.rows).map(row => [row[0], row]));
  const next = JSON.parse(current.rows);
  let stable = old.size === next.length, spendRollback = false, paidRollback = false;
  for (const [id, projectId, spend, paid] of next) {
    const prior = old.get(id);
    if (!prior || prior[1] !== projectId) { stable = false; continue; }
    if (spend !== null && prior[2] !== null && spend < prior[2]) spendRollback = true;
    if (paid !== null && prior[3] !== null && paid < prior[3]) paidRollback = true;
  }
  return [spendRollback ? -1 : Number(stable), paidRollback ? -1 : Number(stable)];
}

function comparableWindow(kind, prior, current, from, to) {
  const ordered = kind === 'browser' ? current.read_to >= prior.read_to : current.read_from >= prior.read_to;
  // Two valid readings of the same daily counter still prove the *amount*
  // of an increase across an outage. They do not prove when it happened.
  const increasedDaily = kind === 'api-daily' && current.spend_fen > prior.spend_fen;
  return ordered && prior.dimension === current.dimension && !current.conflict && !prior.conflict &&
    (current.at - prior.at <= evidenceLifetimeMs || increasedDaily) &&
    [current, prior].every(point => point.read_from >= from && point.read_to <= to && point.read_to - point.at <= evidenceLifetimeMs);
}

function sessionView(row) {
  return {id: row.id, orderAnchorName: row.order_anchor_name, ...(row.order_from != null && {orderFrom: row.order_from}), startedAt: row.started_at, endedAt: row.ended_at, platformSessionId: row.platform_session_id,
    ...(row.room_identity && {roomIdentity: row.room_identity}),
    ...(!row.platform_session_id && row.spend_detected_at != null && {spendDetectedAt: row.spend_detected_at}),
    startSource: row.platform_session_id ? 'platform' : row.spend_detected_at != null ? 'spend' : 'manual'};
}

function scopeView({company, accountId}) { return {company, accountId}; }

function bindingCutoff(binding, session) {
  if (binding.unboundAt === null) return Number.MAX_SAFE_INTEGER;
  // A subsequent edit on the same clock tick as a committed close preserves that show's final sample.
  if (binding.unboundAt === session.ended_at && binding.removedIn !== session.id) return binding.unboundAt;
  return binding.unboundAt - 1;
}

/** Synchronous local ledger. Wire callers validate authorization and live event identity before writing. */
export function createAnchorLedger({directory, clock = Date.now, includeAttribution = true} = {}) {
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'anchor-ledger.sqlite3');
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    transaction(db, () => {
      db.exec(tableSchema);
      db.exec(spendIdleSchema);
      if (!db.prepare('PRAGMA table_info(anchor_api_activity)').all().some(column => column.name === 'growth_edition')) {
        db.exec('ALTER TABLE anchor_api_activity ADD COLUMN growth_edition TEXT');
      }
      if (!db.prepare('PRAGMA table_info(anchor_sessions)').all().some(column => column.name === 'spend_detected_at')) {
        db.exec('ALTER TABLE anchor_sessions ADD COLUMN spend_detected_at INTEGER');
      }
      const columns = db.prepare('PRAGMA table_info(anchor_sessions)').all().map(row => row.name);
      if (!columns.includes('first_spend_date')) db.exec('ALTER TABLE anchor_sessions ADD COLUMN first_spend_date TEXT');
      if (!columns.includes('order_from')) db.exec('ALTER TABLE anchor_sessions ADD COLUMN order_from INTEGER');
      if (!columns.includes('manual_ended_at')) db.exec('ALTER TABLE anchor_sessions ADD COLUMN manual_ended_at INTEGER');
      if (!columns.includes('room_identity')) db.exec('ALTER TABLE anchor_sessions ADD COLUMN room_identity TEXT');
      if (!columns.includes('order_anchor_name')) {
        db.exec(`ALTER TABLE anchor_sessions ADD COLUMN order_anchor_name TEXT;
          UPDATE anchor_sessions SET order_anchor_name=(SELECT name FROM anchors WHERE id=anchor_id)`);
      }
      // Keep the current show's order name in sync even for already-connected writers.
      // Finished shows retain the name used at close for late-arriving payments.
      db.exec(`CREATE TRIGGER IF NOT EXISTS sync_live_order_anchor_name AFTER UPDATE OF name ON anchors
        WHEN NEW.name IS NOT OLD.name BEGIN
          UPDATE anchor_sessions SET order_anchor_name=NEW.name WHERE anchor_id=NEW.id AND ended_at IS NULL;
        END;
        UPDATE anchor_sessions AS s SET order_anchor_name=a.name FROM anchors AS a
        WHERE s.ended_at IS NULL AND s.anchor_id=a.id AND s.order_anchor_name IS NOT a.name`);
    });
    return connectLedger(db, clock, includeAttribution);
  } catch (error) {
    db.close();
    throw error;
  }
}

function connectLedger(db, clock, includeAttribution) {
  const idle = createSpendIdleMonitor(db);
  const anchorRow = db.prepare('SELECT * FROM anchors WHERE id=?');
  const anchorRows = db.prepare('SELECT * FROM anchors ORDER BY rowid');
  const bindingColumns = 'seq,company,account_id AS accountId,bound_at AS boundAt,unbound_at AS unboundAt,previously_bound AS previouslyBound';
  const editedBindings = 'anchor_bindings b LEFT JOIN anchor_live_binding_edits e ON e.binding_id=b.seq';
  const withEdit = `${bindingColumns},e.added_in AS addedIn,e.removed_in AS removedIn`;
  const currentBindings = db.prepare(`SELECT ${withEdit} FROM ${editedBindings} WHERE anchor_id=? AND unbound_at IS NULL ORDER BY seq`);
  const allCurrentBindings = db.prepare(`SELECT anchor_id,${withEdit} FROM ${editedBindings} WHERE unbound_at IS NULL ORDER BY anchor_id,seq`);
  const closedToday = db.prepare(`SELECT ${withEdit} FROM ${editedBindings} WHERE anchor_id=:id
    AND unbound_at>:day AND unbound_at<=:at AND unbound_at>bound_at
    AND (e.removed_in IS NOT NULL OR (e.added_in IS NOT NULL AND bound_at>=:day)) ORDER BY seq`);
  // A late platform close can place the actual show entirely before a live addition.
  const participated = `(b.unbound_at IS NULL OR (b.unbound_at>s.started_at AND b.unbound_at>b.bound_at)
    OR (b.unbound_at=s.ended_at AND e.removed_in IS NOT s.id))
    AND (e.added_in IS NOT s.id OR s.ended_at IS NULL OR b.bound_at<s.ended_at)`;
  const historicalBindings = db.prepare(`SELECT b.seq,b.company,b.account_id AS accountId,b.bound_at AS boundAt,
    b.unbound_at AS unboundAt,e.added_in AS addedIn,e.removed_in AS removedIn FROM anchor_session_bindings sb
    JOIN anchor_sessions s ON s.id=sb.session_id JOIN anchor_bindings b ON b.seq=sb.binding_id
    LEFT JOIN anchor_live_binding_edits e ON e.binding_id=b.seq
    WHERE sb.session_id=? AND ${participated} ORDER BY b.seq`);
  const bindingsDuring = db.prepare(`SELECT ${bindingColumns} FROM anchor_bindings WHERE anchor_id=?
    AND bound_at<? AND (unbound_at IS NULL OR unbound_at>?) ORDER BY seq`);
  const bindingAt = db.prepare(`SELECT ${bindingColumns} FROM anchor_bindings WHERE account_id=? AND company=?
    AND bound_at<=? AND (unbound_at IS NULL OR unbound_at>?) ORDER BY bound_at DESC,seq DESC LIMIT 1`);
  const taken = db.prepare('SELECT anchor_id FROM anchor_bindings WHERE account_id=? AND unbound_at IS NULL');
  const lastBinding = db.prepare(`SELECT unbound_at FROM anchor_bindings WHERE account_id=?
    ORDER BY bound_at DESC,seq DESC LIMIT 1`);
  const addBinding = db.prepare('INSERT INTO anchor_bindings(anchor_id,company,account_id,bound_at,previously_bound) VALUES(?,?,?,?,?)');
  const closeBinding = db.prepare('UPDATE anchor_bindings SET unbound_at=? WHERE seq=?');
  const markLiveAddition = db.prepare('INSERT INTO anchor_live_binding_edits(binding_id,added_in) VALUES(?,?)');
  const markLiveRemoval = db.prepare(`INSERT INTO anchor_live_binding_edits(binding_id,removed_in) VALUES(?,?)
    ON CONFLICT(binding_id) DO UPDATE SET removed_in=excluded.removed_in`);
  const lastScopeChange = db.prepare(`SELECT max(at) AS at FROM (
    SELECT b.bound_at AS at FROM anchor_live_binding_edits e JOIN anchor_bindings b ON b.seq=e.binding_id WHERE e.added_in=?
    UNION ALL SELECT b.unbound_at FROM anchor_live_binding_edits e JOIN anchor_bindings b ON b.seq=e.binding_id WHERE e.removed_in=?)`);
  const sessionSummaryColumns = `seq,id,anchor_id,started_at,ended_at,order_anchor_name,order_from,platform_session_id,
    spend_detected_at,first_spend_date,boundary_issue,room_identity`;
  const live = db.prepare('SELECT * FROM anchor_sessions WHERE anchor_id=? AND ended_at IS NULL');
  const allLive = db.prepare(`SELECT ${sessionSummaryColumns} FROM anchor_sessions WHERE ended_at IS NULL`);
  const sessionById = db.prepare('SELECT * FROM anchor_sessions WHERE anchor_id=? AND id=?');
  const priorShowOnDay = db.prepare(`SELECT 1 FROM anchor_sessions INDEXED BY anchor_sessions_by_end
    WHERE anchor_id=:anchor AND ended_at>:day AND (started_at,seq)<(:start,:seq)
    UNION ALL SELECT 1 FROM anchor_sessions WHERE anchor_id=:anchor AND ended_at IS NULL
    AND (started_at,seq)<(:start,:seq) LIMIT 1`);
  const otherOwnerOnDay = db.prepare(`SELECT 1 FROM anchor_session_bindings sb JOIN anchor_bindings own ON own.seq=sb.binding_id
    LEFT JOIN anchor_live_binding_edits e ON e.binding_id=own.seq
    JOIN anchor_bindings other ON other.account_id=own.account_id AND other.anchor_id<>own.anchor_id
    WHERE sb.session_id=? AND e.added_in IS NOT sb.session_id AND other.bound_at<=own.bound_at AND other.bound_at<?
    AND (other.unbound_at IS NULL OR other.unbound_at>?) LIMIT 1`);
  const markFirstDay = db.prepare('UPDATE anchor_sessions SET first_spend_date=? WHERE id=?');
  const openRevision = db.prepare('SELECT * FROM anchor_sessions WHERE anchor_id=? AND start_revision=?');
  const platformSession = db.prepare('SELECT * FROM anchor_sessions WHERE platform_session_id=?');
  const historyRows = db.prepare(`SELECT ${sessionSummaryColumns} FROM anchor_sessions WHERE anchor_id=? AND ended_at IS NOT NULL
    AND (started_at,seq)<(?,?) ORDER BY started_at DESC,seq DESC LIMIT ?`);
  const nextSession = db.prepare(`SELECT started_at FROM anchor_sessions WHERE anchor_id=? AND (started_at,seq)>(?,?)
    ORDER BY started_at,seq LIMIT 1`);
  const overlapping = db.prepare(`SELECT 1 FROM anchor_sessions WHERE anchor_id=? AND started_at<?
    AND (ended_at IS NULL OR ended_at>?) LIMIT 1`);
  const oldSession = db.prepare(`SELECT 1 FROM anchor_sessions s JOIN anchor_session_bindings sb ON sb.session_id=s.id
    JOIN anchor_bindings b ON b.seq=sb.binding_id LEFT JOIN anchor_live_binding_edits e ON e.binding_id=b.seq
    WHERE b.account_id=:accountId AND s.id<>:sessionId AND s.started_at<=:from AND ${participated}
    AND CASE WHEN b.unbound_at IS NULL OR s.ended_at<b.unbound_at OR (s.ended_at=b.unbound_at AND e.removed_in IS NOT s.id)
      THEN s.ended_at ELSE b.unbound_at-1 END BETWEEN :day AND :from LIMIT 1`);
  const insertAnchor = db.prepare('INSERT INTO anchors(id,name,revision,platform_anchor_id) VALUES(?,?,1,?)');
  const creation = db.prepare('SELECT anchor_id,payload FROM anchor_creations WHERE request_id=?');
  const saveCreation = db.prepare('INSERT INTO anchor_creations VALUES(?,?,?)');
  const roomEdit = db.prepare('SELECT anchor_id,payload FROM anchor_room_edits WHERE anchor_id=? AND revision=?');
  const saveRoomEdit = db.prepare('INSERT INTO anchor_room_edits VALUES(?,?,?)');
  const updateAnchor = db.prepare('UPDATE anchors SET name=?,platform_anchor_id=?,revision=revision+1 WHERE id=?');
  const platformAnchor = db.prepare('SELECT id FROM anchors WHERE platform_anchor_id=?');
  const bump = db.prepare('UPDATE anchors SET revision=revision+1 WHERE id=?');
  const insertSession = db.prepare(`INSERT INTO anchor_sessions(id,anchor_id,started_at,start_revision,platform_session_id,opening_projects,order_anchor_name)
    VALUES(?,?,?,?,?,?,?)`);
  const insertEndedSession = db.prepare(`INSERT INTO anchor_sessions
    (id,anchor_id,started_at,ended_at,start_revision,end_revision,platform_session_id,platform_end,opening_projects,order_anchor_name)
    VALUES(?,?,?,?,?,?,?,1,'[]',?)`);
  const markSpendStart = db.prepare('UPDATE anchor_sessions SET spend_detected_at=? WHERE id=?');
  const reviseSpendStart = db.prepare('UPDATE anchor_sessions SET started_at=?,spend_detected_at=?,opening_projects=? WHERE id=?');
  const confirmPlatformStart = db.prepare('UPDATE anchor_sessions SET started_at=?,platform_session_id=?,opening_projects=?,room_identity=? WHERE id=?');
  const rememberRoomIdentity = db.prepare('UPDATE anchors SET platform_anchor_id=? WHERE id=?');
  const addSessionBinding = db.prepare('INSERT INTO anchor_session_bindings VALUES(?,?)');
  const endSession = db.prepare('UPDATE anchor_sessions SET ended_at=?,end_revision=?,platform_end=?,manual_ended_at=? WHERE id=?');
  const confirmEnd = db.prepare('UPDATE anchor_sessions SET ended_at=?,platform_end=1,boundary_issue=0 WHERE id=?');
  const markBoundary = db.prepare('UPDATE anchor_sessions SET boundary_issue=1 WHERE id=?');

  const getPoint = db.prepare('SELECT * FROM anchor_points WHERE binding_id=? AND edition=? AND kind=? AND at=?');
  const dailyPeakBefore = db.prepare(`SELECT max(spend_fen) AS peak FROM anchor_points
    WHERE binding_id=? AND edition=? AND stat_date=? AND kind='api-daily' AND conflict=0 AND at<?`);
  const priorPoint = db.prepare(`SELECT * FROM anchor_points WHERE binding_id=? AND edition=? AND kind=? AND stat_date=?
    AND at<? ORDER BY at DESC LIMIT 1`);
  const nextPoint = db.prepare(`SELECT * FROM anchor_points WHERE binding_id=? AND edition=? AND kind=? AND stat_date=?
    AND at>? ORDER BY at LIMIT 1`);
  const anomaliesBefore = db.prepare(`SELECT min(CASE WHEN spend_step<0 THEN at END) AS spend,
    min(CASE WHEN paid_step<0 THEN at END) AS paid,min(CASE WHEN conflict=1 THEN at END) AS conflict
    FROM anchor_points INDEXED BY anchor_point_anomalies WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at<?
    AND (spend_step<0 OR paid_step<0 OR conflict=1)`);
  const insertPoint = db.prepare(`INSERT INTO anchor_points(binding_id,edition,kind,at,stat_date,read_from,read_to,
    spend_fen,paid,rows,complete,dimension) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
  const updatePointRead = db.prepare('UPDATE anchor_points SET read_from=?,read_to=? WHERE binding_id=? AND edition=? AND kind=? AND at=?');
  const conflictPoint = db.prepare('UPDATE anchor_points SET conflict=1 WHERE binding_id=? AND edition=? AND kind=? AND at=?');
  const updateStep = db.prepare(`UPDATE anchor_points SET spend_step=?,paid_step=?
    WHERE binding_id=? AND edition=? AND kind=? AND at=?`);
  const compactPoints = db.prepare(`SELECT at,read_from,read_to,spend_fen,paid,spend_step,paid_step,conflict,dimension
    FROM anchor_points WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at BETWEEN ? AND ? ORDER BY at LIMIT ?`);
  compactPoints.setReturnArrays(true);
  const pointPage = db.prepare(`WITH chosen AS MATERIALIZED (
      SELECT p.* FROM json_each(?) span JOIN anchor_points p ON p.binding_id=(span.value->>0)
      WHERE edition=? AND kind=? AND at>=? AND at<? AND p.read_to<=(span.value->>1) ORDER BY at DESC LIMIT ?
    ) SELECT binding_id,at,stat_date,read_from,read_to,spend_fen,paid,complete,dimension,conflict,spend_step,paid_step,
      CASE WHEN ? IS NOT NULL THEN (SELECT value FROM json_each(chosen.rows) WHERE value->>0=? LIMIT 1) END AS entity
    FROM chosen ORDER BY at DESC`);
  const adPointWindow = db.prepare(`SELECT at,read_from,read_to,rows,dimension,complete,conflict FROM anchor_points
    WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at BETWEEN ? AND ? ORDER BY at`);
  const latestPoint = db.prepare(`SELECT at,read_to,spend_fen,conflict FROM anchor_points
    WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at<=? AND read_to<=? ORDER BY at DESC LIMIT 1`);
  const latestValidDaily = db.prepare(`SELECT at,spend_fen FROM anchor_points WHERE binding_id=? AND edition=?
    AND kind='api-daily' AND stat_date=? AND at<=? AND read_to<=? AND spend_fen IS NOT NULL AND conflict=0 ORDER BY at DESC LIMIT 1`);
  const firstPositive = db.prepare(`SELECT at,read_from,read_to,dimension FROM anchor_points INDEXED BY anchor_points_positive_spend
    WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at BETWEEN ? AND ? AND read_to<=?
    AND spend_fen>0 AND conflict=0 ORDER BY at LIMIT 1`);
  const precedingZero = db.prepare(`SELECT at,read_to FROM anchor_points INDEXED BY anchor_points_zero_spend
    WHERE binding_id=? AND edition=? AND kind=? AND stat_date=? AND at>=? AND at<? AND read_to<=?
    AND spend_fen=0 AND conflict=0 AND dimension IS ? ORDER BY at DESC LIMIT 1`);
  const dataVersion = db.prepare('PRAGMA data_version');
  let version = dataVersion.get().data_version;
  const historyCache = new Map();
  let historySize = 0;
  const scanCache = new Map();
  const scansByStream = new Map();

  function dropHistory(id) {
    historySize -= historyCache.get(id)?.size ?? 0;
    historyCache.delete(id);
  }

  function clearHistory() {
    historyCache.clear();
    historySize = 0;
  }

  function dropScan(key) {
    const {stream} = scanCache.get(key);
    const keys = scansByStream.get(stream);
    keys.delete(key);
    if (!keys.size) scansByStream.delete(stream);
    scanCache.delete(key);
  }

  function now() {
    const value = clock();
    if (!isTime(value)) throw new Error('账本时钟无效');
    return value;
  }

  function requireAnchor(id) {
    const row = typeof id === 'string' ? anchorRow.get(id) : null;
    if (!row) throw failure(404, '主播不存在');
    return row;
  }

  function checkRevision(row, revision) {
    if (!isCount(revision) || revision !== row.revision) throw failure(409, '主播信息已更新，请刷新后重试');
  }

  function read(work) {
    if (db.isTransaction) return work();
    return readTransaction(db, () => {
      const current = dataVersion.get().data_version;
      if (current !== version) {
        clearHistory();
        scanCache.clear();
        scansByStream.clear();
        version = current;
      }
      return work();
    });
  }

  function firstDayEligible(session) {
    const day = midnight(session.started_at);
    return !priorShowOnDay.get({anchor: session.anchor_id, day, start: session.started_at, seq: session.seq}) &&
      !otherOwnerOnDay.get(session.id, day + dayMs, day);
  }

  function firstDayConfirmed(session) {
    return session.first_spend_date === stamp(session.started_at) && firstDayEligible(session);
  }

  function confirmFirstDaySpend({id, sessionId, revision} = {}) {
    transaction(db, () => {
      const row = requireAnchor(id);
      const active = live.get(id);
      if (!active || active.id !== sessionId) throw failure(409, '该场次已结束或已切换，请刷新后重试');
      if (firstDayConfirmed(active)) return;
      checkRevision(row, revision);
      if (!firstDayEligible(active)) throw failure(409, '开播当天已记录前场或广告户曾绑定其他主播，无法补入当天累计消耗');
      markFirstDay.run(stamp(active.started_at), sessionId);
      bump.run(id);
    });
    return get(id);
  }

  function rosterEntry(row, accounts, active, at) {
    const confirmed = active && active.first_spend_date === stamp(active.started_at);
    const eligible = active && firstDayEligible(active);
    return {id: row.id, name: row.name, platformAnchorId: row.platform_anchor_id,
      accounts: accounts.map(scopeView), bindings: accounts.map(({company, accountId, boundAt}) => ({company, accountId, boundAt})),
      revision: row.revision, activeSession: active ? {...sessionView(active), firstDaySpendConfirmed: confirmed && eligible,
        canConfirmFirstDaySpend: !confirmed && eligible,
        spendIdle: idle.pendingEnd(accounts, idleFloor(active), stamp(at), at)} : null};
  }

  function idleFloor(session) {
    return Math.max(session.spend_detected_at ?? session.started_at, lastScopeChange.get(session.id, session.id).at ?? 0);
  }

  function mapAnchors(view) {
    const bindings = new Map();
    for (const binding of allCurrentBindings.all()) {
      if (!bindings.has(binding.anchor_id)) bindings.set(binding.anchor_id, []);
      bindings.get(binding.anchor_id).push(binding);
    }
    const active = new Map(allLive.all().map(session => [session.anchor_id, session]));
    return anchorRows.all().map(row => view(row, bindings.get(row.id) ?? [], active.get(row.id)));
  }

  function roster() {
    return read(() => {
      const at = now();
      return mapAnchors((row, accounts, active) => rosterEntry(row, accounts, active, at));
    });
  }

  function roomSaveReceipt({id, revision, requestId, name, accounts, todayRoom}) {
    if (id === undefined ? !isRequestId(requestId) || revision !== undefined :
      typeof id !== 'string' || !id || !Number.isSafeInteger(revision) || revision < 1 || requestId !== undefined) {
      throw failure(400, '请提供新增请求 UUID 或当前主播 ID 和版本');
    }
    const {company, roomId, date, generation, anchorId, handle} = todayRoom;
    const payload = JSON.stringify(['todayRoom', name, accounts.map(accountKey).sort(),
      company, roomId, date, generation ?? null, anchorId, handle]);
    const receipt = id === undefined ? creation.get(requestId.toLowerCase()) : roomEdit.get(id, revision);
    if (receipt && receipt.payload !== payload) throw failure(409, '此保存请求或主播版本已用于不同的资料，请重新读取');
    return {payload, id: receipt?.anchor_id};
  }

  function findTodayRoomSave(input) {
    return read(() => roomSaveReceipt({...input, name: fixedText(input.name, 120, '主播名'),
      accounts: accountList(input.accounts)}).id);
  }

  function save({id, name: value, accounts: input, revision, platformAnchorId, requestId, todayRoom,
    resolvedTodayRoomHandle, allowLiveAccountChange} = {}) {
    const name = fixedText(value, 120, '主播名');
    const accounts = accountList(input);
    let request;
    if (requestId !== undefined) {
      if (id !== undefined || !isRequestId(requestId)) throw failure(400, '新增主播请求须使用有效的 UUID');
      request = requestId.toLowerCase();
    }
    id = transaction(db, () => {
      const roomReceipt = todayRoom && roomSaveReceipt({id, revision, requestId, name, accounts, todayRoom});
      if (roomReceipt?.id) return roomReceipt.id;
      const row = id === undefined ? null : requireAnchor(id);
      if (row) checkRevision(row, revision);
      let platform = row?.platform_anchor_id ?? null;
      if (todayRoom) {
        if (platformAnchorId !== undefined && platformAnchorId !== platform) throw failure(409, '场次编辑不能修改平台主播标识');
        if (resolvedTodayRoomHandle !== undefined && (todayRoom.handle !== null || typeof resolvedTodayRoomHandle !== 'string' ||
            !parseOfficialAnchorIdentity('aweme:' + resolvedTodayRoomHandle))) throw failure(409, '核实的官方主播别名无效');
        // The server may resolve a missing handle from the same official numeric ID in another company.
        // Only the original room reference identifies a retried write.
        const aliases = todayRoomAliases({anchorId: todayRoom.anchorId, handle: resolvedTodayRoomHandle ?? todayRoom.handle});
        const owners = new Set(aliases.map(alias => platformAnchor.get(alias)?.id).filter(Boolean));
        if (owners.size !== (row ? 1 : 0) || (row && !owners.has(row.id))) {
          throw failure(409, '官方主播的中台绑定已变化或存在冲突，请重新读取');
        }
        if (!row) platform = aliases[0];
      } else if (typeof platformAnchorId === 'string' && /^(aweme|ocean-anchor):/u.test(platformAnchorId.trim())) {
        if (!parseOfficialAnchorIdentity(platformAnchorId)) throw failure(400, '官方主播标识格式无效');
        platform = platformAnchorId;
      } else if (platformAnchorId !== undefined) {
        platform = platformAnchorId === null || (typeof platformAnchorId === 'string' && !platformAnchorId.trim()) ?
          null : fixedText(platformAnchorId, 200, '平台主播标识');
      }
      const payload = roomReceipt?.payload ?? (request ? JSON.stringify([name, platform, accounts.map(accountKey).sort()]) : null);
      const receipt = !todayRoom && request && creation.get(request);
      if (receipt) {
        if (receipt.payload !== payload) throw failure(409, '此新增请求已用于不同的主播资料');
        return receipt.anchor_id;
      }
      const owner = platform === null ? null : platformAnchor.get(platform);
      if (owner && owner.id !== id) throw failure(409, '此平台主播标识已绑定其他主播');
      const before = row ? currentBindings.all(row.id) : [];
      const targets = new Set(accounts.map(accountKey));
      const existing = new Set(before.map(accountKey));
      const changed = targets.size !== existing.size || [...targets].some(key => !existing.has(key));
      const active = row && live.get(row.id);
      if (active && (platform !== row.platform_anchor_id || changed && !(todayRoom && allowLiveAccountChange === true))) {
        throw failure(409, '直播场次进行中，请下播后再修改账户或平台主播标识');
      }
      if (row && !changed && name === row.name && platform === row.platform_anchor_id) return row.id;
      for (const account of accounts) {
        // The directory rejects a duplicated advertiser number across companies too.
        const holder = taken.get(account.accountId);
        if (holder && holder.anchor_id !== id) throw failure(409, '此广告户已绑定其他主播');
      }
      const at = now();
      if (active && changed && at < idleFloor(active)) throw failure(409, '本机时间早于场次或账户的变更时间，请核对时钟');
      const anchorId = row?.id ?? randomUUID();
      if (row) updateAnchor.run(name, platform, anchorId);
      else insertAnchor.run(anchorId, name, platform);
      for (const entry of before) {
        if (!targets.has(accountKey(entry))) {
          if (at < entry.boundAt) throw failure(409, '本机时间早于账户绑定时间，请核对时钟');
          closeBinding.run(at, entry.seq);
          if (active) markLiveRemoval.run(entry.seq, active.id);
        }
      }
      for (const account of accounts) {
        if (!existing.has(accountKey(account))) {
          const prior = lastBinding.get(account.accountId);
          if (prior && at < prior.unbound_at) throw failure(409, '本机时间早于上次账户解绑时间，请核对时钟');
          const binding = addBinding.run(anchorId, account.company, account.accountId, at, Number(Boolean(prior)));
          if (active) {
            addSessionBinding.run(active.id, binding.lastInsertRowid);
            markLiveAddition.run(binding.lastInsertRowid, active.id);
          }
        }
      }
      if (row && changed) clearHistory();
      if (request) saveCreation.run(request, anchorId, payload);
      if (todayRoom && row) saveRoomEdit.run(anchorId, revision, payload);
      return anchorId;
    });
    return get(id);
  }

  function openSession(row, accounts, from, platform, openingProjects) {
    const opening = openingList(openingProjects, accounts);
    const sessionId = randomUUID();
    insertSession.run(sessionId, row.id, from, row.revision, platform, JSON.stringify(opening), row.name);
    for (const {seq} of accounts) addSessionBinding.run(sessionId, seq);
    bump.run(row.id);
    return sessionId;
  }

  function start({id, revision, openingProjects = [], startedAt, platformSessionId} = {}) {
    const platform = platformSessionId == null ? null : fixedText(platformSessionId, 200, '平台场次 ID');
    if ((platform === null) !== (startedAt === undefined)) throw failure(400, '平台场次 ID 和实际开播时间须同时提供');
    transaction(db, () => {
      const row = requireAnchor(id);
      const at = now();
      if (startedAt !== undefined && (!isTime(startedAt) || startedAt > at)) throw failure(400, '实际开播时间无效');
      const recognized = platform === null ? null : platformSession.get(platform);
      if (recognized) {
        if (recognized.anchor_id !== id) throw failure(409, '此平台场次已归属其他主播');
        if (recognized.started_at !== startedAt) markBoundary.run(recognized.id);
        dropHistory(recognized.id);
        return;
      }
      const retry = isCount(revision) && openRevision.get(id, revision);
      if (retry && retry.platform_session_id === platform) return;
      checkRevision(row, revision);
      if (live.get(id)) throw failure(409, '主播已有进行中的场次');
      const accounts = currentBindings.all(id);
      if (!accounts.length) throw failure(409, '开播前请为主播绑定广告户');
      const from = startedAt ?? at;
      const last = historyRows.get(id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 1);
      if (last && from < last.ended_at) throw failure(409, '开播时间与上一个场次重叠');
      openSession(row, accounts, from, platform, openingProjects);
    });
    return get(id);
  }

  // Match inferred shows via their triggering reading. A manual opening has no
  // such observation to match, so only accept an exact opening time at close.
  function confirmPlatformSession({id, sessionId, revision, platformSessionId, startedAt, endedAt, platformAt, observedAt = platformAt,
    openingProjects, roomIdentity = null, rememberIdentity = false}) {
    return transaction(db, () => {
      const row = requireAnchor(id);
      checkRevision(row, revision);
      const active = live.get(id);
      if (!active || active.id !== sessionId || active.platform_session_id) return false;
      const inferred = active.spend_detected_at !== null;
      if (roomIdentity !== null && (!inferred || row.platform_anchor_id || !parseOfficialAnchorIdentity(roomIdentity) ||
          platformAnchor.get(roomIdentity))) return false;
      if (rememberIdentity && !roomIdentity) return false;
      if (inferred) {
        if (!isTime(endedAt ?? observedAt) || startedAt > active.spend_detected_at || (endedAt ?? observedAt) < active.spend_detected_at) return false;
      } else if (endedAt === null || startedAt !== active.started_at) return false;
      const last = historyRows.get(id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 1);
      if ((last && startedAt < last.ended_at) || platformSession.get(platformSessionId)) return false;
      const opening = inferred ? revisedOpening(active, openingProjects, currentBindings.all(id)) : active.opening_projects;
      confirmPlatformStart.run(startedAt, platformSessionId, opening, roomIdentity, sessionId);
      if (rememberIdentity) rememberRoomIdentity.run(roomIdentity, id);
      if (endedAt !== null) {
        endSession.run(endedAt, revision, 1, null, sessionId);
        clearHistory();
      }
      bump.run(id);
      return true;
    });
  }

  function end({id, revision, sessionId, endedAt, platformSessionId, manualEndedAt} = {}) {
    if (manualEndedAt !== undefined && (endedAt !== undefined || platformSessionId !== undefined)) {
      throw failure(400, '人工和平台下播时间须分开提交');
    }
    const platform = platformSessionId == null ? null : fixedText(platformSessionId, 200, '平台场次 ID');
    if ((platform === null) !== (endedAt === undefined)) throw failure(400, '平台场次 ID 和实际下播时间须同时提供');
    const actualEnd = platform === null ? manualEndedAt : endedAt;
    transaction(db, () => {
      const row = requireAnchor(id);
      const session = typeof sessionId === 'string' ? sessionById.get(id, sessionId) : null;
      if (!session) throw failure(404, '场次不存在');
      const at = now();
      if (platform !== null && platform !== session.platform_session_id) throw failure(409, '平台场次 ID 与本场不符');
      if (actualEnd !== undefined && (!isTime(actualEnd) || actualEnd < session.started_at || actualEnd > at)) {
        throw failure(400, '实际下播时间无效');
      }
      if (session.ended_at !== null && (revision === session.end_revision || platform !== null)) {
        // A later platform confirmation can correct ended_at. Match manual
        // retries against the time originally submitted for this revision.
        if (platform === null && (manualEndedAt ?? null) !== session.manual_ended_at) {
          throw failure(409, '下播时间与已登记的请求不一致，请刷新后核对');
        }
        if (platform !== null && endedAt !== session.ended_at) {
          const next = nextSession.get(id, session.started_at, session.seq);
          if (session.platform_end || (next && endedAt > next.started_at)) markBoundary.run(sessionId);
          else confirmEnd.run(endedAt, sessionId);
          clearHistory();
        }
        return;
      }
      checkRevision(row, revision);
      if (session.ended_at !== null) throw failure(409, '该场次已经结束');
      if (at < session.started_at) throw failure(409, '本机时间早于开播时间，请核对时钟');
      endSession.run(actualEnd ?? at, revision, Number(platform !== null), manualEndedAt ?? null, sessionId);
      clearHistory();
      bump.run(id);
    });
    return get(id);
  }

  function recordEndedSession({id, revision, platformSessionId, startedAt, endedAt} = {}) {
    const platform = fixedText(platformSessionId, 200, '平台场次 ID');
    transaction(db, () => {
      const row = requireAnchor(id);
      if (!isTime(startedAt) || !isTime(endedAt) || endedAt <= startedAt || endedAt > now()) {
        throw failure(400, '历史场次须提供可信的实际开播与下播时间');
      }
      const known = platformSession.get(platform);
      if (known) {
        if (known.anchor_id !== id) throw failure(409, '此平台场次已归属其他主播');
        if (known.ended_at === null) throw failure(409, '已记录开播，请按原场次处理下播');
        if (known.started_at !== startedAt || (known.platform_end && known.ended_at !== endedAt)) markBoundary.run(known.id);
        else if (!known.platform_end) {
          const next = nextSession.get(id, known.started_at, known.seq);
          if (next && endedAt > next.started_at) markBoundary.run(known.id);
          else confirmEnd.run(endedAt, known.id);
        }
        clearHistory();
        return;
      }
      checkRevision(row, revision);
      if (overlapping.get(id, endedAt, startedAt)) throw failure(409, '历史场次与已记录场次重叠，开下播时间待核');
      const accounts = bindingsDuring.all(id, endedAt, startedAt);
      if (!accounts.length) throw failure(409, '实际场次内没有可核实的历史广告户绑定');
      const sessionId = randomUUID();
      insertEndedSession.run(sessionId, id, startedAt, endedAt, revision, revision, platform, row.name);
      for (const {seq} of accounts) addSessionBinding.run(sessionId, seq);
      bump.run(id);
      // An older confirmed show can make a previously attributed payment ambiguous.
      clearHistory();
    });
    return get(id);
  }

  function getOpening(id) {
    return read(() => {
      const session = live.get(requireAnchor(id).id);
      if (!session || session.boundary_issue) return [];
      const eligible = new Set(currentBindings.all(id).filter(b => b.addedIn !== session.id).map(accountKey));
      return JSON.parse(session.opening_projects).filter(entry => eligible.has(accountKey(entry)));
    });
  }

  function revisedOpening(session, projects, accounts) {
    const opening = openingList(projects, accounts);
    if (lastScopeChange.get(session.id, session.id).at === null) return JSON.stringify(opening);
    const original = new Map(JSON.parse(session.opening_projects).map(entry => [accountKey(entry), new Set(entry.projectIds)]));
    const eligible = new Set(accounts.filter(b => b.addedIn !== session.id).map(accountKey));
    return JSON.stringify(opening.filter(entry => eligible.has(accountKey(entry)) && original.has(accountKey(entry)))
      .map(entry => ({...entry, projectIds: entry.projectIds.filter(id => original.get(accountKey(entry)).has(id))})));
  }

  function record(frame, {spendStart} = {}) {
    const receivedAt = now();
    if (!validFrame(frame, receivedAt)) return false;
    let bindingId, started = false, replaced = false;
    const changes = transaction(db, () => {
      const binding = bindingAt.get(frame.accountId, frame.company, frame.sampledAt, frame.sampledAt);
      if (!binding || (binding.unboundAt !== null && frame.completedAt >= binding.unboundAt)) return [];
      bindingId = binding.seq;
      const monitor = spendStart && frame.source === api && binding.unboundAt === null && frame.statDate === stamp(receivedAt) &&
        taken.get(frame.accountId)?.anchor_id === spendStart.id;
      const previousEnd = monitor ? historyRows.get(spendStart.id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 1)?.ended_at : null;
      let active = monitor ? live.get(spendStart.id) : null;
      let trigger;
      const points = capturePoints(frame, binding, includeAttribution);
      const changed = points.filter(point => {
        const {edition, kind, at, readFrom, readTo, statDate, spend, paid, rows, complete, dimension} = point;
        const key = [bindingId, edition, kind, at];
        const existing = getPoint.get(...key);
        if (existing?.conflict) return false;
        // A new list filter can observe the same platform timestamp. Keep the
        // first scope as the baseline and start the new one at its next timestamp.
        if (existing && kind.startsWith('browser') && existing.dimension !== dimension) return false;
        if (!existing) insertPoint.run(...key, statDate, readFrom, readTo, spend, paid, rows, complete, dimension);
        else if (existing.spend_fen !== spend || existing.paid !== paid || existing.rows !== rows ||
            existing.complete !== complete || existing.dimension !== dimension) conflictPoint.run(...key);
        else if (readTo < existing.read_to || (readTo === existing.read_to && readFrom > existing.read_from)) {
          updatePointRead.run(readFrom, readTo, ...key);
        } else return false;
        if (kind !== 'browser-read' && kind !== 'api-ads') {
          const current = getPoint.get(...key);
          const prior = priorPoint.get(bindingId, edition, kind, statDate, at);
          const next = nextPoint.get(bindingId, edition, kind, statDate, at);
          const steps = counterSteps(prior, current);
          updateStep.run(...steps, ...key);
          const nextSteps = next && counterSteps(current, next);
          if (next) updateStep.run(...nextSteps, bindingId, edition, kind, next.at);
          if (kind === 'api-daily') {
            if (current.conflict || steps[0] < 0) idle.invalidate(bindingId, statDate, at, edition);
            else if (nextSteps && nextSteps[0] < 0) idle.invalidate(bindingId, statDate, next.at, edition);
          }
          if (monitor && kind === 'api-daily' && !existing && !next && prior && spend > prior.spend_fen &&
              (active || previousEnd == null || at - prior.at <= evidenceLifetimeMs || prior.read_from > previousEnd) &&
              comparableWindow(kind, prior, current, Math.max(binding.boundAt, previousEnd ?? 0), receivedAt)) {
            // A corrected daily report can recover the same spend twice. Only
            // the portion beyond its earlier high can open or reopen a show.
            const peak = dailyPeakBefore.get(bindingId, edition, statDate, at).peak;
            if (spend > peak && (!trigger || prior.read_from < trigger.from)) {
              trigger = {from: prior.read_from, after: prior.at, at, edition};
            }
          }
        }
        return true;
      });
      if (monitor) {
        const id = spendStart.id;
        const daily = {};
        for (const p of points.filter(point => point.kind === 'api-daily')) {
          const current = getPoint.get(bindingId, p.edition, p.kind, p.at);
          if (current && !current.conflict && current.spend_step >= 0) daily[p.edition] = p;
        }
        const maySplit = idle.record(bindingId, frame, daily, trigger);
        if (!spendStart.official && ((trigger && !active) || (maySplit && active))) {
          const accounts = currentBindings.all(id);
          const open = (from, at) => {
            const sessionId = openSession(requireAnchor(id), accounts, from, null, spendStart.opening(accounts, from));
            markSpendStart.run(at, sessionId);
            started = true;
          };
          if (!active) open(trigger.from, trigger.at);
          else if (trigger && !active.platform_session_id && active.spend_detected_at !== null &&
              (trigger.at < active.spend_detected_at || trigger.from < active.started_at)) {
            const from = Math.min(trigger.from, active.started_at);
            const opening = from === active.started_at ? active.opening_projects :
              revisedOpening(active, spendStart.opening(accounts, from), accounts);
            reviseSpendStart.run(from, Math.min(trigger.at, active.spend_detected_at), opening, active.id);
            bump.run(id);
            // A backdated inferred opening changes the scope of any previous AI grant.
            started = replaced = true;
            active = live.get(id);
          }
          // A delayed account may complete the proof for several earlier rounds.
          while (active) {
            const boundary = idle.split(accounts, idleFloor(active));
            if (!boundary) break;
            endSession.run(boundary.end, requireAnchor(id).revision, 0, null, active.id);
            clearHistory();
            bump.run(id);
            open(boundary.start, boundary.detected);
            idle.pruneBefore(accounts, boundary.start);
            replaced = true;
            active = live.get(id);
          }
        }
      }
      return changed;
    });
    if (changes.length) {
      for (const {edition, kind, statDate, at} of changes) {
        const stream = streamKey(bindingId, edition, kind, statDate);
        for (const key of scansByStream.get(stream) ?? []) {
          const scan = scanCache.get(key);
          if (at <= scan.lastSeen) dropScan(key);
          else scan.dirty = true;
        }
      }
      const totals = changes.filter(({kind}) => kind === 'api-daily' || kind === 'browser');
      for (const [id, item] of historyCache) {
        if (item.bindings.has(bindingId) && totals.some(({at}) => at >= item.day && at <= item.to)) dropHistory(id);
      }
    }
    if (started) spendStart.onStarted?.({replaced});
    return changes.length !== 0;
  }

  // A daily total can establish the opening balance without completing in the
  // exact millisecond of opening. A flat pair may straddle that boundary, but
  // a positive change across it cannot be assigned to either side.
  function coversDailyOpening(binding, edition, date, from, point, peak, sampledOpening) {
    if (point.at - from > evidenceLifetimeMs || point.spend_fen < peak) return false;
    if (point.at === from || sampledOpening && point.read_from === from || point.spend_fen === 0) return true;
    const prior = priorPoint.get(binding.seq, edition, 'api-daily', date, from);
    return prior && !prior.conflict && prior.read_to <= from && point.at - prior.at <= evidenceLifetimeMs &&
      point.spend_fen === prior.spend_fen;
  }

  function scan(binding, edition, kind, date, from, to, recoverDaily = false, sampledOpening = false) {
    const reconcileDaily = recoverDaily && !includeAttribution;
    const stream = streamKey(binding.seq, edition, kind, date);
    const key = `${stream}/${from}/${recoverDaily}/${sampledOpening}`;
    let cached = scanCache.get(key);
    if (cached) {
      scanCache.delete(key);
      scanCache.set(key, cached);
    }
    if (cached && (to < cached.to || (to > cached.to && to >= cached.unfinishedAt))) cached = null;
    if (cached?.to === to && !cached.dirty) return cached.result;
    if (!cached) {
      const anomaly = anomaliesBefore.get(binding.seq, edition, kind, date, from);
      const issues = new Set();
      if (anomaly.spend !== null || includeAttribution && anomaly.paid !== null) issues.add('counter_rollback');
      if (anomaly.conflict !== null) issues.add('conflicting_observation');
      cached = {stream, lastSeen: from - 1, unfinishedAt: Infinity, previous: null, count: 0,
        peak: recoverDaily ? dailyPeakBefore.get(binding.seq, edition, date, from).peak ?? 0 : 0,
        spendBlocked: anomaly.conflict !== null || anomaly.spend !== null, paidBlocked: anomaly.conflict !== null || anomaly.paid !== null,
        result: {spend: null, paid: null, spendMs: 0, paidMs: 0, pairedMs: 0, firstAt: null, lastAt: null, issues}};
    }
    const {result} = cached;
    for (const [at, read_from, read_to, spend_fen, paid, spend_step, paid_step, conflict, dimension] of
      compactPoints.all(binding.seq, edition, kind, date, cached.lastSeen + 1, to,
      maxPointsPerDay + 1 - cached.count)) {
      const current = {at, read_from, read_to, spend_fen, paid, spend_step, paid_step, conflict, dimension};
      cached.lastSeen = current.at;
      if (cached.count >= maxPointsPerDay) { result.issues.add('observation_limit'); break; }
      cached.count++;
      if (current.read_to > to) cached.unfinishedAt = Math.min(cached.unfinishedAt, current.read_to);
      if (current.read_from < from || current.read_to > to) {
        if (reconcileDaily && current.read_to <= to) {
          if (current.conflict) result.issues.add('conflicting_observation');
          else {
            cached.openingUnderPeak ||= current.spend_fen < cached.peak;
            cached.peak = Math.max(cached.peak, current.spend_fen);
          }
        }
        cached.previous = null;
        continue;
      }
      if (kind === 'browser' && current.dimension !== null) result.issues.add('filtered_browser_list');
      if (current.conflict) {
        result.issues.add('conflicting_observation');
        cached.previous = null;
        cached.spendBlocked = cached.paidBlocked = true;
        continue;
      }
      if (reconcileDaily) {
        if (cached.openingAt === undefined) {
          cached.openingUnderPeak ||= current.spend_fen < cached.peak;
          cached.openingAt = coversDailyOpening(binding, edition, date, from, current, cached.peak, sampledOpening) ? current.at : null;
        }
        // A dip entirely inside this window is settled once the same daily
        // counter reaches its old high. A dip across the opening is ambiguous.
        if (cached.openingUnderPeak || current.spend_fen < cached.peak) result.issues.add('counter_rollback');
        else result.issues.delete('counter_rollback');
      } else if (current.spend_step < 0 || includeAttribution && current.paid_step < 0) result.issues.add('counter_rollback');
      cached.spendBlocked ||= current.spend_step < 0;
      cached.paidBlocked ||= current.paid_step < 0;
      const {previous} = cached;
      if (previous) {
        const span = current.at - previous.at;
        const spendStep = step(kind, current, previous, 'spend_fen');
        const paidStep = step(kind, current, previous, 'paid');
        if (kind === 'browser' && previous.dimension !== current.dimension) result.issues.add('unmatched_spend_counters');
        else if (!comparableWindow(kind, previous, current, from, to)) result.issues.add('observation_gap');
        else {
          if (span > evidenceLifetimeMs) result.issues.add('observation_gap');
          const useSpend = reconcileDaily || (!cached.spendBlocked || recoverDaily) && spendStep > 0;
          const usePaid = includeAttribution && !cached.paidBlocked && paidStep > 0;
          if (useSpend) {
            const baseline = recoverDaily ? Math.max(previous.spend_fen, cached.peak) : previous.spend_fen;
            result.spend = (result.spend ?? 0) + Math.max(0, current.spend_fen - baseline);
            const measuredFrom = previous.at === cached.openingAt ? from : previous.at;
            result.spendMs += current.at - measuredFrom;
            result.firstAt ??= measuredFrom;
            result.lastAt = current.at;
          } else result.issues.add('unmatched_spend_counters');
          if (usePaid) {
            result.paid = (result.paid ?? 0) + (current.paid - previous.paid);
            result.paidMs += span;
          } else if (includeAttribution && kind === 'browser') result.issues.add('unmatched_paid_counters');
          if (useSpend && usePaid) result.pairedMs += span;
        }
      }
      if (recoverDaily) cached.peak = Math.max(cached.peak, current.spend_fen);
      cached.previous = current;
    }
    if (result.spend !== null && !isCount(result.spend)) {
      result.spend = null;
      cached.spendBlocked = true;
      result.issues.add('counter_limit');
    }
    if (result.paid !== null && !isCount(result.paid)) {
      result.paid = null;
      cached.paidBlocked = true;
      result.issues.add('counter_limit');
    }
    cached.to = to;
    cached.dirty = false;
    if (!scanCache.has(key)) {
      if (!scansByStream.has(stream)) scansByStream.set(stream, new Set());
      scansByStream.get(stream).add(key);
    }
    scanCache.set(key, cached);
    if (scanCache.size > scanCacheLimit) dropScan(scanCache.keys().next().value);
    return result;
  }

  function step(kind, next, previous, field) {
    if (next[field] === null || previous[field] === null) return 0;
    if (kind === 'browser') return field === 'paid' ? next.paid_step : next.spend_step;
    return next[field] >= previous[field] ? 1 : -1;
  }

  function today(accounts, at) {
    const date = stamp(at), dayStart = midnight(at);
    const editionsByAccount = accounts.flatMap(binding => editions.map(edition => {
      const to = Math.min(at, (binding.unboundAt ?? Infinity) - 1);
      const liveSegment = binding.addedIn && binding.boundAt >= dayStart;
      const fromBinding = liveSegment || binding.previouslyBound && binding.boundAt > dayStart;
      if (fromBinding) {
        for (const kind of ['api-daily', 'browser']) {
          const observed = scan(binding, edition, kind, date, binding.boundAt, to, Boolean(liveSegment && kind === 'api-daily'));
          if (observed.spend !== null) {
            const tolerance = binding.unboundAt === null ? evidenceLifetimeMs : 0;
            return {spendFen: observed.spend, source: sourceOf(kind), partial: !liveSegment || kind !== 'api-daily' ||
              observed.issues.size > 0 || observed.firstAt !== binding.boundAt || observed.lastAt < to - tolerance ||
              observed.spendMs < observed.lastAt - observed.firstAt};
          }
        }
        return {spendFen: null, source: null, partial: true};
      }
      const point = kind => latestPoint.get(binding.seq, edition, kind, date, to, to);
      const usable = row => row && !row.conflict && row.spend_fen !== null;
      const daily = point('api-daily');
      if (usable(daily)) return {spendFen: daily.spend_fen, source: api,
        partial: to - daily.at > (binding.unboundAt === null ? evidenceLifetimeMs : 0)};
      const list = [point('browser'), point('browser-read')].filter(usable).sort((left, right) => right.read_to - left.read_to)[0];
      return {spendFen: list?.spend_fen ?? null, source: list ? browser : null, partial: true};
    }));
    const total = sumKnown(editionsByAccount.map(e => e.spendFen));
    const amount = total === 0 && editionsByAccount.some(e => e.spendFen === null) ? null : total;
    return {todaySpendFen: amount, todayPartial: amount === null || editionsByAccount.some(e => e.partial),
      todaySpend: Array.from(new Set(editionsByAccount.map(e => e.source).filter(Boolean)))};
  }

  function readSpendActivity(accounts, at) {
    const date = stamp(at);
    const activity = [];
    for (const binding of accounts) {
      let first;
      // Prefer the account daily report for observations with the same timestamp.
      for (const kind of ['api-daily', 'browser', 'browser-read']) {
        for (const edition of editions) {
          const point = firstPositive.get(binding.seq, edition, kind, date, binding.boundAt, at, at);
          if (point && (!first || point.at < first.at)) first = {...point, edition, kind};
        }
      }
      if (!first) continue;
      const {edition, kind} = first;
      let previousZeroAt = null;
      if (kind !== 'browser-read' && first.read_to - first.at <= evidenceLifetimeMs) {
        const scope = [binding.seq, edition, kind, date];
        const zero = precedingZero.get(...scope, binding.boundAt, first.at, first.read_from, first.dimension);
        if (zero && zero.read_to - zero.at <= evidenceLifetimeMs) {
          const anomaly = anomaliesBefore.get(...scope, first.at + 1);
          if (anomaly.spend === null && anomaly.conflict === null) previousZeroAt = zero.at;
        }
      }
      activity.push({...scopeView(binding), observedAt: first.at, previousZeroAt, edition, source: sourceOf(kind)});
    }
    return activity;
  }

  // The user has attributed the opening day's cumulative API spend to this show.
  // Use the last unambiguous report available by its cutoff, including later downward corrections.
  function confirmedDailySpend(binding, edition, date, day, right) {
    const latest = latestPoint.get(binding.seq, edition, 'api-daily', date, right, right);
    const issues = new Set();
    if (latest?.conflict) issues.add('conflicting_observation');
    const point = latest && !latest.conflict ? latest : latestValidDaily.get(binding.seq, edition, date, right, right);
    return {spend: point?.spend_fen ?? null, firstAt: point ? day : null, lastAt: point?.at ?? null,
      spendMs: point ? point.at - day : 0, issues};
  }

  function hasPriorPaidWindow(binding, session, day) {
    return includeAttribution && Boolean(oldSession.get({accountId: binding.accountId, sessionId: session.id,
      from: Math.max(session.started_at, binding.boundAt), day}));
  }

  function sessionStats(session, at, {managed = false} = {}) {
    const preferApi = session.spend_detected_at !== null && !session.platform_session_id;
    const closedAtCutoff = session.ended_at !== null && at >= session.ended_at;
    const strictRightBoundary = session.ended_at !== null && (!managed || closedAtCutoff);
    const cacheHistory = closedAtCutoff && !managed;
    const cached = cacheHistory ? historyCache.get(session.id) : null;
    if (cached) {
      historyCache.delete(session.id);
      historyCache.set(session.id, cached);
      return cached.result;
    }
    const bindings = historicalBindings.all(session.id);
    const from = session.started_at;
    // The display may include the authorized daily total from midnight. An
    // evaluation paired with session orders needs its own opening baseline.
    const confirmedDate = !managed && firstDayConfirmed(session) ? session.first_spend_date : null;
    const to = Math.max(from, Math.min(at, session.ended_at ?? at));
    // A management window ending at Beijing midnight has no coverage obligation
    // on the new day. Reuse the prior day's confirmed close.
    const last = managed && to > from && to === midnight(to) ? to - 1 : to;
    const first = Math.max(midnight(from), midnight(last) - (maxDays - 1) * dayMs);
    const issues = new Set();
    if (first > from) issues.add('day_limit');
    if (session.boundary_issue) issues.add('conflicting_live_boundary');
    const days = [];
    for (let day = first; day <= last; day += dayMs) {
      if (day === to && to > from && strictRightBoundary) break;
      days.push({day, date: stamp(day), dayFrom: Math.max(day, from), dayTo: Math.min(day + dayMs - 1, to)});
    }
    const all = [];
    const accounts = bindings.map(binding => {
      const byEdition = [];
      for (const {day, date, dayFrom, dayTo} of days) {
        const left = Math.max(dayFrom, binding.boundAt), right = Math.min(dayTo, bindingCutoff(binding, session));
        const confirmed = date === confirmedDate && binding.addedIn !== session.id;
        if ((!confirmed && left > dayFrom && binding.addedIn !== session.id) ||
            (right < dayTo && binding.removedIn !== session.id)) issues.add('partial_binding');
        if (left > right) continue;
        const carryIn = hasPriorPaidWindow(binding, session, day);
        for (const edition of editions) {
          const apiSpend = confirmed ? confirmedDailySpend(binding, edition, date, day, right)
            : scan(binding, edition, 'api-daily', date, left, right, preferApi || !includeAttribution, preferApi && left === from);
          const browserCounts = !includeAttribution && (confirmed || apiSpend.spend !== null) ? null : scan(binding, edition, 'browser', date, left, right);
          if (!includeAttribution) {
            const spend = confirmed || apiSpend.spend !== null ? apiSpend : browserCounts;
            const notes = new Set([...spend.issues].map(issue => issue === 'filtered_browser_list' ? 'filtered_spend_list' : issue));
            if (spend.spend === null) notes.add('missing_spend');
            if (spend.firstAt !== (confirmed ? day : left) || spend.spendMs < (spend.lastAt ?? left) - (spend.firstAt ?? left) ||
                (spend.lastAt ?? left) < right - (!strictRightBoundary && right === to ? evidenceLifetimeMs : 0)) notes.add('unobserved_boundary');
            const entry = {edition, statDate: date, spendFen: spend.spend, spendSource: spend.spend === null ? null : spend === apiSpend ? api : browser,
              measuredFrom: spend.firstAt, measuredTo: spend.lastAt, issues: [...notes]};
            byEdition.push(entry);
            all.push(entry);
            for (const note of notes) issues.add(note);
            continue;
          }
          const filtered = browserCounts.issues.has('filtered_browser_list');
          const pendingPaid = carryIn && browserCounts.paid > 0 ? browserCounts.paid : 0;
          const mayPair = browserCounts.pairedMs > 0 && browserCounts.pairedMs === browserCounts.paidMs &&
            browserCounts.pairedMs === browserCounts.spendMs && browserCounts.spend !== null && browserCounts.paid !== null;
          const useBrowser = !confirmed && browserCounts.spend !== null && (apiSpend.spend === null ||
            (!preferApi && mayPair && !filtered && !pendingPaid && browserCounts.spendMs >= apiSpend.spendMs));
          const spend = useBrowser ? browserCounts : apiSpend;
          const sameWindow = spend.firstAt === browserCounts.firstAt && spend.lastAt === browserCounts.lastAt &&
            spend.spendMs === browserCounts.spendMs && spend.spendMs === spend.lastAt - spend.firstAt && spend.spend === browserCounts.spend;
          const notes = new Set([...spend.issues, ...browserCounts.issues]);
          if (pendingPaid) notes.add('unassigned_paid');
          if (spend.spend === null || browserCounts.paid === null) notes.add('missing_comparable_counters');
          if (spend.firstAt === null || spend.firstAt > left || spend.spendMs < (spend.lastAt ?? left) - (spend.firstAt ?? left) ||
              (spend.lastAt ?? left) < right - (!strictRightBoundary && right === to ? evidenceLifetimeMs : 0)) notes.add('unobserved_boundary');
          const entry = {edition, statDate: date,
            spendFen: spend.spend, spendSource: spend.spend !== null ? (useBrowser ? browser : api) : null,
            paid: pendingPaid ? null : browserCounts.paid, paidSource: browserCounts.paid !== null ? browser : null, pendingPaid,
            mayPair: !confirmed && mayPair && !filtered && (useBrowser || (preferApi && sameWindow)) && !pendingPaid,
            observedPaid: browserCounts.paid, windowSpendFen: mayPair ? browserCounts.spend : null,
            measuredFrom: spend.firstAt, measuredTo: spend.lastAt, issues: [...notes]};
          byEdition.push(entry);
          all.push(entry);
          for (const note of notes) issues.add(note);
        }
      }
      return {...binding, editions: byEdition};
    });
    const metrics = reduceMetrics(all, issues);
    const result = {metrics, accounts};
    if (cacheHistory) {
      const size = 16 + bindings.length + all.length;
      historyCache.set(session.id, {result, day: midnight(from), to, size, bindings: new Set(bindings.map(b => b.seq))});
      historySize += size;
      while (historySize > historyCacheLimit) dropHistory(historyCache.keys().next().value);
    }
    return result;
  }

  function reduceMetrics(entries, issues) {
    const reduce = field => {
      const total = sumKnown(entries.map(entry => entry[field]));
      return total === 0 && entries.some(e => e[field] === null) ? null : total;
    };
    const spendFen = reduce('spendFen');
    if (!includeAttribution) {
      if (spendFen === null) issues.add('missing_spend');
      return {sessionSpendFen: spendFen, sessionPartial: issues.size > 0, issues: [...issues],
        gaps: [...issues].map(issue => gapLabels[issue]), sources: {sessionSpend: [...new Set(entries.map(entry => entry.spendSource).filter(Boolean))]}};
    }
    const paid = reduce('paid');
    const observedPaid = reduce('observedPaid'), windowSpendFen = reduce('windowSpendFen');
    const pendingPaid = sumKnown(entries.map(e => e.pendingPaid));
    const blockers = ['day_limit', 'partial_binding', 'conflicting_live_boundary', 'counter_rollback',
      'conflicting_observation', 'counter_limit', 'observation_limit'];
    const comparable = !blockers.some(issue => issues.has(issue));
    const mayPair = comparable && entries.every(e => e.mayPair);
    const mayPairWindow = comparable && entries.every(e => e.windowSpendFen !== null);
    const cost = (spend, count) => spend !== null && count > 0 ? Number((2n * BigInt(spend) + BigInt(count)) / (2n * BigInt(count))) : null;
    if (spendFen === null || paid === null) issues.add('missing_comparable_counters');
    const gaps = [...issues].map(issue => gapLabels[issue]);
    if (pendingPaid > 0) gaps.push(`${pendingPaid} 次归因付费回传待核`);
    return {sessionSpendFen: spendFen, sessionPaid: paid, costPerOrderFen: mayPair ? cost(spendFen, paid) : null, pendingPaid,
      observedPaid, windowSpendFen, windowCostPerOrderFen: mayPairWindow ? cost(windowSpendFen, observedPaid) : null,
      sessionPartial: issues.size > 0, issues: [...issues], gaps, paidBasis: paid === null ? null : 'observed-platform-attributed-payments',
      sources: {sessionSpend: [...new Set(entries.map(e => e.spendSource).filter(Boolean))],
        sessionPaid: [...new Set(entries.map(e => e.paidSource).filter(Boolean))]}};
  }

  function distinctAccounts(accounts) {
    return Array.from(new Map(accounts.map(account => [accountKey(account), scopeView(account)])).values());
  }

  function pastSession(session, at) {
    const {accounts, metrics} = sessionStats(session, at);
    return {...sessionView(session), firstDaySpendConfirmed: firstDayConfirmed(session), accounts: distinctAccounts(accounts), metrics: {...structuredClone(metrics), partial: metrics.sessionPartial}};
  }

  function fullView(row, accounts, active, at, limit, withSpendActivity = false) {
    const todayBindings = [...accounts, ...closedToday.all({id: row.id, day: midnight(at), at})];
    const {todaySpend, ...todayMetrics} = today(todayBindings, at);
    const current = active && sessionStats(active, at);
    const {sources, ...sessionMetrics} = current?.metrics ?? {
      sessionSpendFen: null, sessionPaid: null, costPerOrderFen: null, pendingPaid: null, observedPaid: null,
      windowSpendFen: null, windowCostPerOrderFen: null, sessionPartial: false,
      issues: [], gaps: [], paidBasis: null, sources: {sessionSpend: [], sessionPaid: []},
    };
    return {...rosterEntry(row, accounts, active, at), metricAccounts: distinctAccounts([...todayBindings, ...(current?.accounts ?? [])]),
      ...(withSpendActivity && {spendActivity: readSpendActivity(accounts, at)}),
      history: limit ? historyRows.all(row.id, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, limit).map(entry => pastSession(entry, at)) : [],
      metrics: {...todayMetrics, ...sessionMetrics, sources: {todaySpend, ...sources}, partial: todayMetrics.todayPartial || sessionMetrics.sessionPartial,
        gaps: [...sessionMetrics.gaps, ...(todayMetrics.todayPartial ? ['今日消耗有缺口或部分使用浏览器列表读数'] : [])]}};
  }

  function get(id, {historyLimit, spendActivity} = {}) {
    const limit = pageSize(historyLimit, defaultHistoryLimit, 20, 0);
    return read(() => {
      const row = requireAnchor(id), at = now();
      return fullView(row, currentBindings.all(id), live.get(id), at, limit, spendActivity === true);
    });
  }

  function list({historyLimit} = {}) {
    const limit = pageSize(historyLimit, defaultHistoryLimit, 20, 0);
    return read(() => {
      const at = now();
      return mapAnchors((row, accounts, active) => fullView(row, accounts, active, at, limit));
    });
  }

  function history({id, before, limit} = {}) {
    const count = pageSize(limit, defaultHistoryLimit, 20);
    return read(() => {
      requireAnchor(id);
      const cursor = typeof before === 'string' ? sessionById.get(id, before) : null;
      if (before !== undefined && (!cursor || cursor.ended_at === null)) throw failure(400, '历史场次游标无效');
      const at = now(), rows = historyRows.all(id, cursor?.started_at ?? Number.MAX_SAFE_INTEGER, cursor?.seq ?? Number.MAX_SAFE_INTEGER, count + 1);
      const sessions = rows.slice(0, count).map(row => pastSession(row, at));
      return {sessions, nextBefore: rows.length > count ? sessions.at(-1).id : null};
    });
  }

  function sessionAccounts({id, sessionId} = {}) {
    return read(() => distinctAccounts(historicalBindings.all(requireSession(id, sessionId).id)));
  }

  function managedSpend({id, sessionId, asOf} = {}) {
    if (asOf !== undefined && !isTime(asOf)) throw failure(400, '经营消耗查询截止无效');
    return read(() => {
      const session = requireSession(id, sessionId);
      const at = Math.min(now(), asOf ?? Number.MAX_SAFE_INTEGER, session.ended_at ?? Number.MAX_SAFE_INTEGER);
      const detail = sessionStats(session, at, {managed: true});
      const summarize = (stats, cutoff) => managedLedgerSpend({...sessionView(session), ...stats}, cutoff, (binding, edition, from, to) => {
        const date = stamp(to), stream = [binding.seq, edition, 'api-daily'];
        const closing = getPoint.get(...stream, to);
        const earlier = priorPoint.get(...stream, date, from + 1);
        return earlier && closing && earlier.read_to <= from && earlier.spend_fen === closing.spend_fen &&
          comparableWindow('api-daily', earlier, closing, Math.max(session.started_at, binding.boundAt),
            Math.min(cutoff, bindingCutoff(binding, session)));
      });
      const result = summarize(detail, at);
      if (at !== session.ended_at || result.complete || result.coverage) return result;
      // Closing can fall between polls. Recover a fully checked earlier
      // prefix without moving its end to the recorded stop time.
      const lastRead = detail.accounts.reduce((latest, account) => account.editions.reduce((current, row) =>
        row.measuredTo != null && row.measuredTo < at ? Math.max(current, row.measuredTo) : current, latest), session.started_at);
      if (lastRead <= session.started_at) return result;
      const prefix = summarize(sessionStats(session, lastRead, {managed: true}), lastRead);
      return prefix.complete || prefix.coverage ? prefix : result;
    });
  }

  function collectAdStats(binding, entries, session, budget, to, ads) {
    let limited = false;
    for (const {edition, statDate} of entries) {
      const day = Date.parse(`${statDate}T00:00:00+08:00`);
      const from = Math.max(day, session.started_at, binding.boundAt);
      const right = Math.min(day + dayMs - 1, to, bindingCutoff(binding, session));
      const carryIn = hasPriorPaidWindow(binding, session, day);
      const daily = new Map();
      for (const kind of ['browser', 'api-ads']) {
        const anomaly = anomaliesBefore.get(binding.seq, edition, kind === 'browser' ? kind : 'api-daily', statDate, right + 1);
        const spendCut = Math.min(anomaly.spend ?? Infinity, anomaly.conflict ?? Infinity);
        const paidCut = Math.min(anomaly.paid ?? Infinity, anomaly.conflict ?? Infinity);
        let previous, old;
        const blockedSpend = new Set(), blockedPaid = new Set();
        for (const row of adPointWindow.iterate(binding.seq, edition, kind, statDate, from, right)) {
          budget.remaining -= Buffer.byteLength(row.rows);
          if (--budget.points < 0 || budget.remaining < 0) { limited = true; break; }
          if (row.conflict) { previous = old = null; continue; }
          const counters = JSON.parse(row.rows);
          if (previous && comparableWindow(kind, previous, row, from, right) &&
              (kind === 'browser' || (row.dimension === previous.dimension && row.dimension === reportDimension(edition)))) {
            for (const [adId, parentId, spend, paid] of counters) {
              const prior = old.get(adId);
              if (!prior || prior[1] !== parentId) continue;
              const key = `${edition}/${adId}`;
              if (!ads.has(key) && !daily.has(key) && ads.size + daily.size >= detailAdLimit) { limited = true; continue; }
              let ad = daily.get(key);
              if (!ad) { ad = {id: adId, projectId: parentId, edition, browserSpend: null,
                apiSpend: null, paid: null, pendingPaid: 0, partial: false}; daily.set(key, ad); }
              if (spend !== null && prior[2] !== null && spend < prior[2]) blockedSpend.add(adId);
              if (paid !== null && prior[3] !== null && paid < prior[3]) blockedPaid.add(adId);
              const spent = row.at >= spendCut || blockedSpend.has(adId) ? null : delta(prior[2], spend);
              const paidChange = !includeAttribution || row.at >= paidCut || blockedPaid.has(adId) ? null : delta(prior[3], paid);
              const spendField = kind === 'browser' ? 'browserSpend' : 'apiSpend';
              if (spent !== null) ad[spendField] = sumKnown([ad[spendField], spent]);
              if (paidChange !== null) {
                if (carryIn && paidChange > 0) ad.pendingPaid += paidChange;
                else ad.paid = sumKnown([ad.paid, paidChange]);
              }
              ad.partial ||= !row.complete || !previous.complete || spent === null || includeAttribution && kind === 'browser' && paidChange === null;
            }
          }
          previous = row;
          old = new Map(counters.map(item => [item[0], item]));
        }
      }
      for (const [key, ad] of daily) {
        let saved = ads.get(key);
        if (!saved) {
          saved = {id: ad.id, ...(ad.projectId && {projectId: ad.projectId}), edition: ad.edition,
            spendFen: null, paid: null, pendingPaid: 0, sources: [], partial: false};
          ads.set(key, saved);
        }
        saved.spendFen = sumKnown([saved.spendFen, ad.browserSpend ?? ad.apiSpend]);
        saved.paid = sumKnown([saved.paid, ad.paid]);
        saved.pendingPaid += ad.pendingPaid;
        saved.partial ||= ad.partial || ad.pendingPaid > 0;
        const source = ad.browserSpend !== null ? browser : ad.apiSpend !== null ? api : null;
        if (source && !saved.sources.includes(source)) saved.sources.push(source);
      }
      if (budget.remaining < 0 || budget.points < 0) break;
    }
    return limited;
  }

  function getSession({id, sessionId} = {}) {
    return read(() => {
      const session = requireSession(id, sessionId);
      const at = now(), to = Math.min(at, session.ended_at ?? at);
      const detail = sessionStats(session, at);
      const budget = {remaining: detailByteLimit, points: detailPointLimit};
      const groups = new Map();
      for (const binding of detail.accounts) {
        const key = accountKey(binding);
        if (!groups.has(key)) groups.set(key, {...scopeView(binding), entries: [], ads: new Map(), adsPartial: false});
        const group = groups.get(key);
        group.entries.push(...binding.editions);
        if (collectAdStats(binding, binding.editions, session, budget, to, group.ads)) group.adsPartial = true;
      }
      const accounts = [...groups.values()].map(({company, accountId, entries, ads, adsPartial}) => {
        const issues = new Set(entries.flatMap(entry => entry.issues));
        if (adsPartial) issues.add('detail_limit');
        const metrics = reduceMetrics(entries, issues);
        const rows = [...ads.values()].map(({paid, pendingPaid, ...ad}) => includeAttribution ? {...ad,
          paid: paid === 0 && pendingPaid ? null : paid, pendingPaid, observedPaid: sumKnown([paid, pendingPaid || null])} : ad);
        return {company, accountId,
          editions: entries.map(({mayPair, ...entry}) => ({...entry, issues: [...entry.issues]})),
          metrics: {...metrics, partial: metrics.sessionPartial}, ads: rows, adsPartial};
      });
      return {...sessionView(session), firstDaySpendConfirmed: firstDayConfirmed(session), accounts, metrics: {...structuredClone(detail.metrics), partial: detail.metrics.sessionPartial}};
    });
  }

  function requireSession(id, sessionId) {
    requireAnchor(id);
    const row = typeof sessionId === 'string' ? sessionById.get(id, sessionId) : null;
    if (!row) throw failure(404, '场次不存在');
    return row;
  }

  function intervals({id, sessionId, company, accountId, edition, source = browser, adId, before, limit} = {}) {
    if (!editions.includes(edition) || ![api, browser].includes(source) || (adId !== undefined && !isId(adId)) ||
        (before !== undefined && !isTime(before))) throw failure(400, '区间查询范围无效');
    const count = pageSize(limit, 12, 40);
    return read(() => {
      const session = requireSession(id, sessionId);
      const bindings = historicalBindings.all(sessionId).filter(row => row.company === company && row.accountId === accountId);
      if (!bindings.length) throw failure(404, '场次没有这个广告户');
      const kind = source === browser ? 'browser' : adId ? 'api-ads' : 'api-daily';
      const at = now(), from = session.started_at, to = Math.min(session.ended_at ?? at, at);
      const rows = pointPage.all(JSON.stringify(bindings.map(b => [b.seq, bindingCutoff(b, session)])), edition, kind, from,
        Math.min(to + 1, before ?? to + 1), count + 2, adId ?? null, adId ?? null);
      const output = [];
      for (let i = 0; i < count && i + 1 < rows.length; i++) {
        const row = rows[i], prior = rows[i + 1];
        if (row.stat_date !== prior.stat_date || row.binding_id !== prior.binding_id) continue;
        const binding = bindings.find(entry => entry.seq === row.binding_id);
        const comparable = comparableWindow(kind, prior, row, Math.max(from, binding.boundAt), Math.min(to, bindingCutoff(binding, session)));
        let spendFen = null, paid = null;
        const old = JSON.parse(prior.entity ?? 'null');
        const next = JSON.parse(row.entity ?? 'null');
        if (comparable && (!adId || (old && next && old[1] === next[1] && row.dimension === prior.dimension &&
            (kind === 'browser' || row.dimension === reportDimension(edition))))) {
          const anomaly = anomaliesBefore.get(binding.seq, edition, kind === 'api-ads' ? 'api-daily' : kind, row.stat_date, row.at + 1);
          if (kind === 'api-daily' && (!includeAttribution || session.spend_detected_at !== null && !session.platform_session_id) &&
              row.spend_fen >= prior.spend_fen) {
            const peak = dailyPeakBefore.get(binding.seq, edition, row.stat_date, row.at).peak;
            spendFen = Math.max(0, row.spend_fen - Math.max(prior.spend_fen, peak ?? 0));
          } else if (anomaly.conflict === null && anomaly.spend === null) {
            spendFen = adId ? delta(old[2], next[2]) : step(kind, row, prior, 'spend_fen') > 0 ? delta(prior.spend_fen, row.spend_fen) : null;
          }
          if (anomaly.conflict === null && anomaly.paid === null) {
            paid = adId ? delta(old[3], next[3]) : step(kind, row, prior, 'paid') > 0 ? delta(prior.paid, row.paid) : null;
          }
        }
        const carryIn = paid > 0 && hasPriorPaidWindow(binding, session, midnight(row.at));
        output.push({statDate: row.stat_date, from: prior.at, to: row.at, source, edition,
          ...(adId && {adId}), spendFen, observedPaid: paid, paid: carryIn ? null : paid, pendingPaid: carryIn ? paid : 0,
          partial: !row.complete || !prior.complete || row.at - prior.at > evidenceLifetimeMs ||
            spendFen === null || source === browser && (paid === null || Boolean(carryIn))});
      }
      return {intervals: output, nextBefore: rows.length > count + 1 ? rows[count - 1].at : null};
    });
  }

  function recordApiGap(account, at) {
    if (!isTime(at) || at > now()) return;
    transaction(db, () => {
      const binding = bindingAt.get(account.accountId, account.company, at, at);
      if (binding && binding.unboundAt === null) idle.gap(binding.seq, at);
    });
  }

  return {list, get, roster, save, findTodayRoomSave, start, end, confirmFirstDaySpend, confirmPlatformSession, recordEndedSession, getOpening, record, recordApiGap, history, sessionAccounts,
    getSession, managedSpend, intervals, close: () => db.close()};
}
