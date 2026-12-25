import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {readTransaction} from '../runtime/transaction.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {businessText} from './managed-round-context.mjs';

const platformId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const identifier = value => label(value) && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value);
const emptyFacts = () => ({receipts: [], absent: []});

const partialNotes = new Set(['单元已开启，父项目未取得许可；该广告仍未投放。',
  '按原键确认单元已开启、父项目许可未发出；该广告仍未投放。']);
const switchSql = `SELECT state AS status, note, promotion_sent AS promotionSent, project_sent AS projectSent,
  company, account, owner, edition, ad, project, enabled FROM switches WHERE key=?`;

const switchProject = action => action.projectId ?? (action.edition === 'standard' ? action.adId : null);
function validSwitch(action) {
  const projectId = switchProject(action);
  return platformId(action.adId) && platformId(projectId) && (action.edition === 'standard') === (action.adId === projectId) &&
    (action.promotionId == null || (action.edition === 'marketing' && action.promotionId === action.adId)) &&
    (action.requestId == null || action.key === action.requestId) && action.templateId == null && action.templateRevision == null;
}

function switchReceipt(row, scope, {id, sessionId, action}) {
  const {key, edition, adId} = action, projectId = switchProject(action);
  if (row.company !== scope.company || row.account !== scope.accountId || row.owner !== JSON.stringify([scope.anchorId, sessionId]) ||
      row.edition !== edition || row.ad !== adId || row.project !== projectId || row.enabled !== Number(action.action === 'enable') ||
      !['verified', 'unchanged', 'skipped'].includes(row.status)) return null;
  const partial = row.status === 'skipped' && edition === 'marketing' && action.action === 'enable' &&
    row.promotionSent === 1 && row.projectSent === 0 && partialNotes.has(row.note);
  return {id, key, status: row.status, projectId, ...(edition === 'marketing' && {promotionId: adId}),
    ...(partial && {partial: true, note: '单元已开启，父项目未开启，该广告仍未投放。'})};
}

// Read the original intent and both layers in one SQLite snapshot. A frozen session
// retains proof that closed creation was verified even after a later switch.
const creationSql = `SELECT o.template_revision AS revision, o.verified_at AS verifiedAt, o.frozen_session_id AS frozen,
    o.anchor_id AS anchor, o.origin_session_id AS session, o.company, o.account_id AS account, o.edition,
    o.template_id AS template, o.purpose, o.cleanup_requested_at AS cleanup, o.cleaned_at AS cleaned,
    p.object_id AS projectId, p.create_status AS projectStatus, p.read_status AS projectRead,
    u.object_id AS promotionId, u.create_status AS promotionStatus, u.read_status AS promotionRead
  FROM closed_ad_operations o
  LEFT JOIN closed_ad_layers p ON p.operation_seq=o.seq AND p.layer='project'
  LEFT JOIN closed_ad_layers u ON u.operation_seq=o.seq AND u.layer='promotion'
  WHERE o.request_id=?`;

function validCreation(action) {
  const {key, templateId, templateRevision, projectId, promotionId} = action;
  return /^auto-create-[0-9a-f]{64}$/u.test(key) && label(templateId) && businessText(templateId, 160) &&
    ((label(templateRevision) && businessText(templateRevision, 256)) || (Number.isSafeInteger(templateRevision) && templateRevision >= 1)) &&
    action.adId == null && (projectId == null || platformId(projectId)) &&
    (promotionId == null || (action.edition === 'marketing' && platformId(promotionId) && promotionId !== projectId)) &&
    (action.requestId == null || action.requestId === key);
}

function creationReceipt(row, scope, {id, sessionId, action}) {
  const {key, edition, templateId, templateRevision} = action;
  if (row.anchor !== scope.anchorId || row.session !== sessionId || row.company !== scope.company ||
      row.account !== scope.accountId || row.edition !== edition || row.template !== templateId ||
      row.purpose !== 'production' || row.cleanup !== null || row.cleaned !== null || row.revision !== JSON.stringify(templateRevision) ||
      (row.frozen !== null && row.frozen !== sessionId) ||
      (action.projectId != null && action.projectId !== row.projectId) ||
      (action.promotionId != null && action.promotionId !== row.promotionId)) return null;
  const {projectId, promotionId} = row;
  const verified = (row.verifiedAt !== null || row.frozen === sessionId) && platformId(projectId) &&
    (edition === 'standard' || platformId(promotionId));
  const failed = [row.projectStatus, row.promotionStatus].includes('failed') &&
    ![row.projectStatus, row.promotionStatus].includes('submitting') && ![row.projectRead, row.promotionRead].includes('enabled');
  if (!verified && !failed) return null;
  return {id, key, status: verified ? 'verified' : 'failed', requestId: key,
    ...(platformId(projectId) && {projectId}), ...(platformId(promotionId) && {promotionId})};
}

// Require the original STRICT tables, column types and primary keys before accepting
// absence. An empty replacement file or a partial schema is not the application ledger.
const switchSchema = {switches: {pk: 'key', text: 'key company account owner edition ad project state note',
  integer: 'enabled project_sent promotion_sent permit_until'}};
const creationSchema = {
  closed_ad_operations: {pk: 'seq', text: 'request_id anchor_id company account_id edition template_id template_revision purpose origin_session_id source_ids frozen_session_id',
    integer: 'seq created_at verified_at cleanup_requested_at cleaned_at'},
  closed_ad_layers: {pk: 'operation_seq layer', text: 'layer create_status object_id create_receipt_id delete_receipt_id read_status delete_status',
    integer: 'operation_seq read_at budget_fen frozen_read_at frozen_budget_fen read_revision children_empty delete_attempt deleted_at'},
  closed_ad_test_cleanup: {pk: 'company account_id edition', text: 'company account_id edition', integer: 'generation'},
};
function recognizedSchema(db, schema) {
  const table = db.prepare("SELECT strict FROM pragma_table_list WHERE schema='main' AND name=? AND type='table'");
  const columns = db.prepare("SELECT name,type,pk FROM pragma_table_info(?, 'main') ORDER BY pk");
  const matches = Object.entries(schema).every(([name, required]) => {
    if (table.get(name)?.strict !== 1) return false;
    const fields = columns.all(name), types = new Map(fields.map(field => [field.name, field.type]));
    return fields.filter(field => field.pk).map(field => field.name).join(' ') === required.pk &&
      required.text.split(' ').every(field => types.get(field) === 'TEXT') &&
      required.integer.split(' ').every(field => types.get(field) === 'INTEGER');
  });
  if (!matches || schema === switchSchema) return matches;
  return Boolean(db.prepare(`SELECT 1 FROM pragma_index_list('closed_ad_operations') i
    WHERE i.[unique]=1 AND i.partial=0 AND
      (SELECT group_concat(name) FROM pragma_index_info(i.name))='request_id'`).get());
}

function readSource(directory, scope, entries, name, sql, schema, receipt, checkAbsent) {
  if (!entries.length) return emptyFacts();
  let db;
  try {
    db = openPrivateDb(directory, name, {readOnly: true});
    if (!db) return emptyFacts();
    return readTransaction(db, () => {
      if (!recognizedSchema(db, schema)) return emptyFacts();
      const statement = db.prepare(sql), facts = emptyFacts(), rows = new Map();
      for (const entry of entries) {
        const {id, action} = entry;
        if (!rows.has(action.key)) rows.set(action.key, statement.get(action.key));
        const row = rows.get(action.key);
        if (row) {
          const value = receipt(row, scope, entry);
          if (value) facts.receipts.push(value);
        } else if (checkAbsent && (action.action === 'create_closed' || /^[0-9a-f]{64}$/u.test(action.key)) &&
            (action.action !== 'create_closed' || (action.projectId == null && action.promotionId == null))) {
          facts.absent.push({id, key: action.key});
        }
      }
      // A damaged key index can hide an existing intent. Check once for the whole
      // batch, only when a globally missing key might release a dispatch lock.
      if (facts.absent.length && db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') return emptyFacts();
      return facts;
    });
  } catch {
    return emptyFacts();
  } finally { db?.close(); }
}

export function readManagedReceiptFacts(directory, scope, pending, checkAbsent = true) {
  if (!pending?.length || !directory || !identifier(scope?.anchorId) || !companies.includes(scope.company) ||
      !platformId(scope.accountId)) return emptyFacts();
  try { if (!privateDirectory(directory)) return emptyFacts(); } catch { return emptyFacts(); }
  const entries = pending.filter(entry => identifier(entry?.id) && identifier(entry.sessionId) && label(entry.action?.key) &&
    ['standard', 'marketing'].includes(entry.action.edition));
  const switches = readSource(directory, scope, entries.filter(({action}) =>
    ['enable', 'pause'].includes(action.action) && validSwitch(action)),
  'autonomous-switches.sqlite3', switchSql, switchSchema, switchReceipt, checkAbsent);
  const creations = readSource(directory, scope, entries.filter(({action}) =>
    action.action === 'create_closed' && validCreation(action)),
  'closed-ad-book.sqlite3', creationSql, creationSchema, creationReceipt, checkAbsent);
  return {receipts: switches.receipts.concat(creations.receipts), absent: switches.absent.concat(creations.absent)};
}

export function readManagedReceipts(directory, scope, pending) {
  return readManagedReceiptFacts(directory, scope, pending, false).receipts;
}
