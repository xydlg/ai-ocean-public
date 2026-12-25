import {hash} from 'node:crypto';
import {companies} from '../dashboard/company-accounts.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';

/**
 * createClosedAdBook({directory, platform, clock})
 *
 * create({requestId, anchorId, company, accountId, edition, templateId,
 *   templateRevision, purpose = 'test', sessionId?}, {signal, checkAllowed})
 * A caller that checks test authority before create can capture testCleanupGeneration(scope)
 * first and pass it as options.expectedTestCleanupGeneration. Only the first ledger entry saves this value.
 * get/inspect/cleanup({requestId, anchorId, company, accountId, edition}, options?)
 * list({anchorId, company?, accountId?, edition?, limit?})
 * freezeForSession({...operationScope, sessionId, expectedBudgetFen?}, {signal, checkAllowed})
 * frozenForSession({anchorId, company, accountId, sessionId, edition?})
 * testExclusions({company, accountId, edition}) -> {projectIds, promotionIds, blocked}
 * Model callers use these exclusions for API and browser evidence as well as
 * control candidates. blocked requires withholding that account's edition until
 * the original create receipt identifies the test object or confirms no write.
 *
 * The operation view includes status, requestId/scope, templateId/revision,
 * purpose, projectId, promotionId, budgetFen, verifiedAt, frozenSessionId and layers.
 * Only production objects can be frozen. frozenForSession returns their original
 * disabled-state and budget proof. Workspace callers must use live readback for
 * current state and verify the active session, edition and account before writes.
 * For ads created before a session exists, expectedBudgetFen is required and
 * must come from that session's explicit budget authorization.
 * checkAllowed(context) must return true before each platform call or freeze.
 *
 * Platform methods take (request, {signal, checkAllowed}). The same options are
 * available on the request for adapters that accept one argument.
 * Object calls carry the exact company/accountId/edition/layer, id (where known),
 * parentId, and durable requestKey for writes. createLayer always gets enabled:false.
 * prepare returns the exact company/accountId/edition/templateId/templateRevision,
 * status:'ready', closedOnCreate/readById:true, layers and sourceIds.
 * Tests additionally require deleteById and reconcileByKey to recover lost create receipts.
 * createLayer/reconcileCreate return the exact object scope and requestKey with
 * source:'create_response'/'request_receipt', status:'created' and a new id, or
 * definitive 'not_sent'/'rejected'. A live 'not_sent' response permits an explicitly
 * replayed, pre-session production request to resume the same layer and key.
 * createLayer may use request.recordCreateReceipt(reply) to store a validated
 * 'created' response synchronously before returning it to the caller.
 * deleteLayer and optional reconcileDelete use
 * 'delete_response'/'request_receipt' and 'acknowledged'/'accepted'/'deleted' for acknowledged deletes.
 * readLayer returns the exact object scope and id with source:'readback', complete:true,
 * observedAt, and status:'present' with enabled and any observed daily budgetFen, or status:'absent'. A confirmed
 * tombstone uses deleted:true. Marketing project cleanup requires childrenComplete:true
 * and childIds:[] at readback, and the adapter must honor requireEmptyChildren at delete.
 */

const routes = {standard: ['project'], marketing: ['project', 'promotion']};
const scopeKeys = ['company', 'accountId', 'edition'];
const templateKeys = ['templateId', 'templateRevision'];
const objectKeys = [...scopeKeys, 'layer', 'parentId'];
const platformId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const label = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.isWellFormed() && value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
const matches = (reply, request, keys) => reply && keys.every(key => reply[key] === request[key]);
const positiveFen = value => Number.isSafeInteger(value) && value > 0;
const pendingOperation = "cleaned_at IS NULL AND (verified_at IS NULL OR purpose='test')";
const frozenOperation = "purpose='production' AND cleanup_requested_at IS NULL";
const claimedLayer = "object_id IS NOT NULL OR create_status='submitting'";
const awaitingRemoval = "create_status='submitting' OR delete_status<>'verified'";
const pendingLayer = `(${claimedLayer}) AND (${awaitingRemoval})`;
const duplicateStageMessage = '同一修订的正式备单已核实关闭且尚未接管，请核对原回执';
const staleTestMessage = '该户同版已有其他测试广告完成回收，请重新确认后创建';
const unknownTestGenerationMessage = '旧测试请求缺少原回收记录，请重新确认后创建';

const schema = `
  CREATE TABLE IF NOT EXISTS closed_ad_operations (
    seq INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    anchor_id TEXT NOT NULL,
    company TEXT NOT NULL CHECK(company IN ('orgalpha','orgbravo')),
    account_id TEXT NOT NULL,
    edition TEXT NOT NULL CHECK(edition IN ('standard','marketing')),
    template_id TEXT NOT NULL,
    template_revision TEXT NOT NULL CHECK(json_valid(template_revision)),
    purpose TEXT NOT NULL CHECK(purpose IN ('test','production')),
    origin_session_id TEXT,
    source_ids TEXT CHECK(json_valid(source_ids)),
    created_at INTEGER NOT NULL,
    verified_at INTEGER,
    cleanup_requested_at INTEGER,
    cleaned_at INTEGER,
    frozen_session_id TEXT,
    test_cleanup_generation INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS closed_ad_by_anchor ON closed_ad_operations(anchor_id,seq DESC);
  CREATE INDEX IF NOT EXISTS closed_ad_pending_account ON closed_ad_operations(company,account_id,edition)
    WHERE ${pendingOperation};
  CREATE INDEX IF NOT EXISTS closed_ad_test_account ON closed_ad_operations(company,account_id,edition)
    WHERE purpose='test';
  CREATE INDEX IF NOT EXISTS closed_ad_frozen_account ON closed_ad_operations(anchor_id,company,account_id,frozen_session_id)
    WHERE frozen_session_id IS NOT NULL AND ${frozenOperation};
  CREATE TABLE IF NOT EXISTS closed_ad_layers (
    operation_seq INTEGER NOT NULL REFERENCES closed_ad_operations(seq),
    layer TEXT NOT NULL CHECK(layer IN ('project','promotion')),
    create_status TEXT NOT NULL DEFAULT 'ready' CHECK(create_status IN ('ready','submitting','received','failed')),
    object_id TEXT,
    create_receipt_id TEXT,
    delete_receipt_id TEXT,
    read_status TEXT CHECK(read_status IN ('disabled','enabled','absent','unconfirmed')),
    read_at INTEGER,
    budget_fen INTEGER CHECK(budget_fen > 0),
    frozen_read_at INTEGER,
    frozen_budget_fen INTEGER CHECK(frozen_budget_fen > 0),
    read_revision INTEGER NOT NULL DEFAULT 0,
    children_empty INTEGER NOT NULL DEFAULT 0 CHECK(children_empty IN (0,1)),
    delete_status TEXT NOT NULL DEFAULT 'ready' CHECK(delete_status IN ('ready','submitting','accepted','failed','verified')),
    delete_attempt INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    CHECK((create_status='received')=(object_id IS NOT NULL)),
    PRIMARY KEY(operation_seq,layer)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS closed_ad_by_id ON closed_ad_layers(object_id) WHERE object_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS closed_ad_submitting_layer ON closed_ad_layers(operation_seq) WHERE create_status='submitting';
  CREATE INDEX IF NOT EXISTS closed_ad_claimed_layer ON closed_ad_layers(operation_seq) WHERE ${claimedLayer};
  CREATE TABLE IF NOT EXISTS closed_ad_project_only (
    operation_seq INTEGER PRIMARY KEY REFERENCES closed_ad_operations(seq),
    project_id TEXT NOT NULL,
    observed_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS closed_ad_test_cleanup (
    company TEXT NOT NULL,
    account_id TEXT NOT NULL,
    edition TEXT NOT NULL,
    generation INTEGER NOT NULL,
    PRIMARY KEY(company,account_id,edition)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS closed_ad_advance_test_cleanup
    AFTER UPDATE OF cleaned_at ON closed_ad_operations
    WHEN OLD.cleaned_at IS NULL AND NEW.cleaned_at IS NOT NULL AND NEW.purpose='test'
      AND EXISTS (SELECT 1 FROM closed_ad_layers WHERE operation_seq=NEW.seq AND object_id IS NOT NULL)
    BEGIN
      INSERT INTO closed_ad_test_cleanup (company,account_id,edition,generation)
      VALUES (NEW.company,NEW.account_id,NEW.edition,1)
      ON CONFLICT(company,account_id,edition) DO UPDATE SET generation=generation+1;
    END;
  DROP INDEX IF EXISTS closed_ad_by_account;
  DROP INDEX IF EXISTS closed_ad_by_session;
`;

function requireValue(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), {status});
}

function targetOf(input) {
  const {company, accountId, edition} = input ?? {};
  requireValue(companies.includes(company) && platformId(accountId) && typeof edition === 'string' && Object.hasOwn(routes, edition),
    '请选择企业、完整广告户号和广告版本');
  return {company, accountId, edition};
}

function scopeOf(input) {
  const target = targetOf(input);
  const {requestId, anchorId} = input;
  requireValue(label(requestId) && label(anchorId), '需要有效的创建请求 ID 和主播 ID');
  return {requestId, anchorId, ...target};
}

function intentOf(input) {
  const scope = scopeOf(input);
  const {templateId, templateRevision, purpose = 'test', sessionId = null} = input;
  requireValue(label(templateId) && (label(templateRevision) ||
    Number.isSafeInteger(templateRevision) && templateRevision >= 1), '需要有效的模板 ID 和修订');
  requireValue(['test', 'production'].includes(purpose) && (sessionId === null || label(sessionId)), '创建用途或场次 ID 无效');
  return {...scope, templateId, templateRevision, purpose, sessionId};
}

function intentFrom(row) {
  return {requestId: row.request_id, anchorId: row.anchor_id, company: row.company, accountId: row.account_id,
    edition: row.edition, templateId: row.template_id, templateRevision: JSON.parse(row.template_revision),
    purpose: row.purpose, sessionId: row.origin_session_id};
}

function operationKey(requestId, layer, action, attempt = 1) {
  return hash('sha256', JSON.stringify([requestId, layer, action, attempt]), 'hex');
}

function prepared(reply, intent) {
  const expected = routes[intent.edition];
  return matches(reply, intent, [...scopeKeys, ...templateKeys]) && reply.status === 'ready' &&
    reply.closedOnCreate === true && reply.readById === true &&
    (intent.purpose !== 'test' || reply.deleteById === true && reply.reconcileByKey === true) &&
    Array.isArray(reply.layers) && reply.layers.length === expected.length &&
    expected.every((layer, i) => reply.layers[i] === layer) &&
    Array.isArray(reply.sourceIds) && reply.sourceIds.length <= 256 && [...reply.sourceIds].every(platformId);
}

function receiptOf(reply, request, source) {
  return matches(reply, request, [...objectKeys, 'requestKey']) && reply.source === source ? reply : null;
}

export function createClosedAdBook({directory, platform = {}, clock = Date.now} = {}) {
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'closed-ad-book.sqlite3');
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    transaction(db, () => {
      db.exec(schema);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('closed_ad_operations') WHERE name='test_cleanup_generation'").get()) {
        db.exec('ALTER TABLE closed_ad_operations ADD COLUMN test_cleanup_generation INTEGER');
      }
    });
    return connect(db, platform, clock);
  } catch (error) {
    db.close();
    throw error;
  }
}

function connect(db, platform, clock) {
  const find = db.prepare('SELECT * FROM closed_ad_operations WHERE request_id=?');
  const findLayers = db.prepare(`SELECT * FROM closed_ad_layers WHERE operation_seq=?
    ORDER BY CASE layer WHEN 'project' THEN 0 ELSE 1 END`);
  const findLayer = db.prepare('SELECT * FROM closed_ad_layers WHERE operation_seq=? AND layer=?');
  const add = db.prepare(`INSERT INTO closed_ad_operations
    (request_id,anchor_id,company,account_id,edition,template_id,template_revision,purpose,origin_session_id,created_at,test_cleanup_generation)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const saveSources = db.prepare('UPDATE closed_ad_operations SET source_ids=? WHERE seq=?');
  const addLayer = db.prepare('INSERT INTO closed_ad_layers(operation_seq,layer) VALUES(?,?)');
  // Look up the exact ID first. Starting from the account walks unrelated history under the write lock.
  const existingId = db.prepare(`SELECT 1 FROM closed_ad_layers l CROSS JOIN closed_ad_operations o ON o.seq=l.operation_seq
    WHERE o.company=? AND o.account_id=? AND o.edition=? AND l.object_id=? AND l.layer=? LIMIT 1`);
  // Tests keep their place until cleanup commits, including after the last deletion readback.
  const pendingOther = db.prepare(`SELECT 1 FROM closed_ad_operations o
    WHERE company=? AND account_id=? AND edition=? AND seq<>? AND ${pendingOperation}
      AND NOT EXISTS (SELECT 1 FROM closed_ad_project_only WHERE operation_seq=o.seq)
      AND EXISTS (SELECT 1 FROM closed_ad_layers WHERE operation_seq=o.seq AND (${claimedLayer})
        AND (o.purpose='test' OR ${awaitingRemoval})) LIMIT 1`);
  const cleanupGeneration = db.prepare(`SELECT generation FROM closed_ad_test_cleanup WHERE company=? AND account_id=? AND edition=?`);
  const verifiedStage = db.prepare(`SELECT 1 FROM closed_ad_operations
    WHERE anchor_id=? AND company=? AND account_id=? AND edition=? AND template_id=? AND template_revision=?
      AND origin_session_id IS NULL AND frozen_session_id IS NULL AND verified_at IS NOT NULL AND ${frozenOperation} LIMIT 1`);
  const claimCreate = db.prepare(`UPDATE closed_ad_layers SET create_status='submitting' WHERE operation_seq=? AND layer=?`);
  const recordCreate = db.prepare(`UPDATE closed_ad_layers SET create_status=?,object_id=?,create_receipt_id=?
    WHERE operation_seq=? AND layer=?`);
  const claimRead = db.prepare(`UPDATE closed_ad_layers SET read_revision=read_revision+1
    WHERE operation_seq=? AND layer=? AND delete_attempt=? AND delete_status<>'verified'
    RETURNING read_revision`);
  const recordRead = db.prepare(`UPDATE closed_ad_layers SET read_status=?,read_at=?,budget_fen=?,children_empty=?
    WHERE operation_seq=? AND layer=? AND read_revision=? AND delete_attempt=? AND delete_status<>'verified'`);
  const summary = db.prepare(`UPDATE closed_ad_operations SET verified_at=? WHERE seq=?`);
  const beginCleanup = db.prepare(`UPDATE closed_ad_operations
    SET cleanup_requested_at=coalesce(cleanup_requested_at,?),verified_at=NULL WHERE seq=? RETURNING *`);
  const claimDelete = db.prepare(`UPDATE closed_ad_layers SET delete_status='submitting',delete_attempt=?,delete_receipt_id=NULL
    WHERE operation_seq=? AND layer=?`);
  const recordDelete = db.prepare(`UPDATE closed_ad_layers SET delete_status=?,delete_receipt_id=coalesce(delete_receipt_id,?)
    WHERE operation_seq=? AND layer=? AND delete_attempt=? AND delete_status='submitting'`);
  const verifyDelete = db.prepare(`UPDATE closed_ad_layers SET delete_status='verified',deleted_at=? WHERE operation_seq=? AND layer=?`);
  const pendingLayers = db.prepare(`SELECT 1 FROM closed_ad_layers WHERE operation_seq=? AND (${pendingLayer}) LIMIT 1`);
  const completeCleanup = db.prepare('UPDATE closed_ad_operations SET cleaned_at=? WHERE seq=? AND cleaned_at IS NULL');
  const listRows = db.prepare(`SELECT * FROM closed_ad_operations WHERE anchor_id=?
    AND (? IS NULL OR company=?) AND (? IS NULL OR account_id=?) AND (? IS NULL OR edition=?)
    ORDER BY seq DESC LIMIT ?`);
  const pendingAutonomousRow = db.prepare(`SELECT * FROM closed_ad_operations o
    WHERE anchor_id=? AND company=? AND account_id=? AND edition=? AND purpose='production'
      AND request_id GLOB 'auto-create-*' AND ${pendingOperation} AND frozen_session_id IS NULL
      AND EXISTS (SELECT 1 FROM closed_ad_layers WHERE operation_seq=o.seq AND (${claimedLayer}))
    ORDER BY seq LIMIT 1`);
  const frozen = db.prepare(`SELECT * FROM closed_ad_operations WHERE anchor_id=? AND company=? AND account_id=?
    AND frozen_session_id=? AND (? IS NULL OR edition=?) AND ${frozenOperation} ORDER BY seq`);
  const testLayers = db.prepare(`SELECT layer,object_id,create_status FROM closed_ad_operations o
    CROSS JOIN closed_ad_layers l ON l.operation_seq=o.seq
    WHERE company=? AND account_id=? AND edition=? AND purpose='test' AND (${claimedLayer}) ORDER BY o.seq`);
  testLayers.setReturnArrays(true);
  // A missing create receipt blocks the whole edition. Returned IDs are permanently
  // excluded at their original layer, even after verified deletion.
  const scopedTestLayers = `FROM closed_ad_layers l CROSS JOIN closed_ad_operations o ON o.seq=l.operation_seq
    WHERE o.company=:company AND o.account_id=:accountId AND o.edition=:edition AND o.purpose='test'`;
  const testConflict = db.prepare(`SELECT CASE
    WHEN EXISTS(SELECT 1 ${scopedTestLayers} AND l.create_status='submitting') THEN 'pending'
    WHEN EXISTS(SELECT 1 ${scopedTestLayers} AND l.object_id IN (:projectId,:promotionId)
      AND ((l.layer='project' AND l.object_id=:projectId) OR (l.layer='promotion' AND l.object_id=:promotionId))) THEN 'matched'
    END AS reason`);
  const ledgerVersion = db.prepare('SELECT data_version, total_changes() AS writes FROM pragma_data_version');
  const exclusionCache = new Map();
  let cachedVersion, cachedWrites, cachedIds = 0;

  function now() {
    const value = clock();
    requireValue(Number.isSafeInteger(value) && value >= 0, '账本时钟无效', 500);
    return value;
  }

  function scoped(input) {
    const scope = scopeOf(input), row = find.get(scope.requestId);
    requireValue(row && matches(intentFrom(row), scope, ['anchorId', ...scopeKeys]), '未找到本主播本户的创建请求', 404);
    return row;
  }

  function hasVerifiedStage({anchorId, company, accountId, edition, templateId, templateRevision, purpose, sessionId}) {
    return purpose === 'production' && sessionId === null &&
      Boolean(verifiedStage.get(anchorId, company, accountId, edition, templateId, JSON.stringify(templateRevision)));
  }

  function testCleanupGeneration(input) {
    const {company, accountId, edition} = targetOf(input);
    return cleanupGeneration.get(company, accountId, edition)?.generation ?? 0;
  }

  function present(row, atFreeze = false) {
    const intent = intentFrom(row), stages = findLayers.all(row.seq);
    const layers = stages.map(layer => ({
      layer: layer.layer, id: layer.object_id, createStatus: layer.create_status, deleteStatus: layer.delete_status,
      enabled: atFreeze || layer.read_status === 'disabled' ? false : layer.read_status === 'enabled' ? true : null,
      verifiedAt: atFreeze ? layer.frozen_read_at : layer.read_status === 'disabled' ? layer.read_at : null,
      deletedAt: layer.deleted_at, budgetFen: atFreeze ? layer.frozen_budget_fen : layer.budget_fen,
      requestKey: operationKey(intent.requestId, layer.layer, 'create'), platformRequestId: layer.create_receipt_id,
      deleteRequestKey: layer.delete_attempt ? operationKey(intent.requestId, layer.layer, 'delete', layer.delete_attempt) : null,
      deletePlatformRequestId: layer.delete_receipt_id,
    }));
    let status = stages.length ? 'ready' : 'blocked';
    if (stages.some(layer => layer.object_id)) status = 'awaiting_readback';
    if (stages.some(layer => layer.create_status === 'failed')) status = 'failed';
    if (stages.some(layer => layer.read_status === 'enabled')) status = row.frozen_session_id === null ? 'unsafe' : 'enabled';
    if (stages.some(layer => layer.create_status === 'submitting')) status = 'uncertain';
    if (atFreeze || row.verified_at !== null) status = 'verified';
    if (row.cleanup_requested_at !== null) status = 'cleanup_pending';
    if (row.cleaned_at !== null) status = 'cleaned';
    const project = layers.find(layer => layer.layer === 'project');
    const errors = {
      blocked: intent.purpose === 'test' ? '当前连接尚未核实关闭创建、回读、删除和丢失回执的查证能力' :
        '当前连接尚未核实关闭创建和回读的能力',
      uncertain: '创建结果待核，请按原请求核对',
      failed: intent.purpose === 'test' ? '测试广告创建未完成，可核对已创建对象并清理' :
        '创建未完成，请核对原请求与已生成的 ID',
      unsafe: '独立回读发现广告开启，请按新 ID 核对和清理',
      cleanup_pending: '删除尚待独立回读，父项目还需要核实子单元已清空',
    };
    return {...intent, status, error: errors[status] ?? null, projectId: project?.id ?? null, budgetFen: project?.budgetFen ?? null,
      promotionId: layers.find(layer => layer.layer === 'promotion')?.id ?? null, layers, createdAt: row.created_at,
      verifiedAt: atFreeze ? Math.min(...layers.map(layer => layer.verifiedAt)) : row.verified_at,
      cleanupRequestedAt: row.cleanup_requested_at, cleanedAt: row.cleaned_at,
      frozenSessionId: row.frozen_session_id};
  }

  function updateVerified(row) {
    if (row.cleanup_requested_at !== null) {
      if (row.verified_at !== null) summary.run(null, row.seq);
      return;
    }
    const layers = findLayers.all(row.seq);
    const complete = layers.length === routes[row.edition].length &&
      layers.every(layer => layer.create_status === 'received' && layer.read_status === 'disabled');
    const verifiedAt = complete ? Math.min(...layers.map(layer => layer.read_at)) : null;
    if (verifiedAt !== row.verified_at) summary.run(verifiedAt, row.seq);
  }

  async function authorize(options, action, request) {
    const {checkAllowed, signal} = options;
    signal?.throwIfAborted();
    const allowed = typeof checkAllowed === 'function' && await checkAllowed({...request, action, signal});
    signal?.throwIfAborted();
    requireValue(allowed === true, '当前授权不允许该广告操作', 403);
  }

  async function platformCall(method, options, action, request) {
    const {signal} = options;
    const checkAllowed = async () => {
      try { await authorize(options, action, request); return true; } catch { return false; }
    };
    signal?.throwIfAborted();
    try { return await platform[method]({...request, signal, checkAllowed}, {signal, checkAllowed}); }
    catch { return null; }
  }

  function objectRequest(row, stage, action, signal) {
    const intent = intentFrom(row);
    const parentId = stage.layer === 'promotion' ? findLayer.get(row.seq, 'project').object_id : null;
    const deletion = action === 'delete';
    return {...intent, layer: stage.layer, id: stage.object_id, parentId,
      requestKey: operationKey(intent.requestId, stage.layer, action, deletion ? stage.delete_attempt : 1),
      platformRequestId: deletion ? stage.delete_receipt_id : stage.create_receipt_id, signal};
  }

  function saveCreate(row, request, reply, source) {
    const receipt = receiptOf(reply, request, source);
    if (!receipt) return;
    return transaction(db, () => {
      const stage = findLayer.get(row.seq, request.layer);
      if (stage.create_status !== 'submitting') return;
      const auditId = label(receipt.platformRequestId) ? receipt.platformRequestId : null;
      let status = 'submitting', id = null;
      if (receipt.status === 'created' && platformId(receipt.id) && receipt.id !== request.parentId &&
          !JSON.parse(find.get(row.request_id).source_ids).includes(receipt.id) &&
          !existingId.get(row.company, row.account_id, row.edition, receipt.id, request.layer)) {
        status = 'received';
        id = receipt.id;
      } else if (['not_sent', 'rejected'].includes(receipt.status) && receipt.id == null) {
        const resumable = receipt.status === 'not_sent' && source === 'create_response' &&
          row.purpose === 'production' && row.origin_session_id === null;
        status = resumable ? 'ready' : 'failed';
      }
      const platformReceipt = status === 'ready' ? null : stage.create_receipt_id ?? auditId;
      recordCreate.run(status, id, platformReceipt, row.seq, request.layer);
      return status === 'received';
    });
  }

  async function reconcileCreate(row, stage, options) {
    if (stage.create_status !== 'submitting' || typeof platform.reconcileCreate !== 'function') return;
    const request = objectRequest(row, stage, 'create', options.signal);
    await authorize(options, 'reconcile_create', request);
    const reply = await platformCall('reconcileCreate', options, 'reconcile_create', request);
    saveCreate(row, request, reply, 'request_receipt');
  }

  async function probe(row, stage, options) {
    if (!stage.object_id || stage.delete_status === 'verified' || typeof platform.readLayer !== 'function') return;
    const request = objectRequest(row, stage, 'read', options.signal);
    await authorize(options, 'read', request);
    const started = now();
    const ticket = claimRead.get(row.seq, stage.layer, stage.delete_attempt);
    if (!ticket) return;
    const read = await platformCall('readLayer', options, 'read', {...request, readStartedAt: started});
    const at = now();
    const valid = matches(read, request, [...objectKeys, 'id']) && read.source === 'readback' && read.complete === true &&
      Number.isSafeInteger(read.observedAt) && read.observedAt >= started && read.observedAt <= at;
    let state = 'unconfirmed';
    if (valid && read.status === 'present' && typeof read.enabled === 'boolean') state = read.enabled ? 'enabled' : 'disabled';
    if (valid && read.status === 'absent') state = 'absent';
    const budget = ['enabled', 'disabled'].includes(state) && positiveFen(read.budgetFen) &&
      (read.budgetMode === undefined || read.budgetMode === 'BUDGET_MODE_DAY') ? read.budgetFen : null;
    const emptyChildren = valid && read.status === 'present' && read.childrenComplete === true &&
      Array.isArray(read.childIds) && read.childIds.length === 0;
    return transaction(db, () => {
      const current = find.get(row.request_id);
      const changed = recordRead.run(state, valid ? read.observedAt : null, budget, Number(emptyChildren), row.seq,
        stage.layer, ticket.read_revision, stage.delete_attempt);
      if (!changed.changes) return;
      if (state === 'absent' && row.cleanup_requested_at !== null &&
          (read.deleted === true || stage.delete_status === 'accepted')) {
        verifyDelete.run(read.observedAt, row.seq, stage.layer);
      }
      updateVerified(current);
      return ticket.read_revision;
    });
  }

  async function prepare(row, intent, options) {
    const required = ['prepare', 'createLayer', 'readLayer'];
    if (intent.purpose === 'test') required.push('reconcileCreate', 'deleteLayer');
    if (!required.every(method => typeof platform[method] === 'function')) return;
    const request = {...intent, enabled: false, signal: options.signal};
    await authorize(options, 'prepare', request);
    const reply = await platformCall('prepare', options, 'prepare', request);
    if (!prepared(reply, intent)) return null;
    const sources = JSON.stringify([...new Set(reply.sourceIds)].sort());
    return transaction(db, () => {
      const current = find.get(row.request_id);
      if (current.cleanup_requested_at !== null) return null;
      if (current.source_ids !== null) return current.source_ids === sources ? reply : null;
      saveSources.run(sources, row.seq);
      for (const layer of routes[row.edition]) addLayer.run(row.seq, layer);
      return reply;
    });
  }

  async function sendCreate(row, stage, parentRead, plan, options) {
    const request = {...objectRequest(row, stage, 'create', options.signal), enabled: false};
    await authorize(options, 'create', request);
    const claimed = transaction(db, () => {
      const current = find.get(row.request_id), layer = findLayer.get(row.seq, stage.layer);
      if (current.cleanup_requested_at !== null || layer.create_status !== 'ready') return false;
      if (stage.layer === 'project') {
        let conflict;
        if (hasVerifiedStage(request)) conflict = duplicateStageMessage;
        if (request.purpose === 'test' && testCleanupGeneration(request) !== current.test_cleanup_generation) {
          conflict = current.test_cleanup_generation === null ? unknownTestGenerationMessage : staleTestMessage;
        }
        if (conflict) {
          // Keep the stale key terminal so replay still cannot create.
          recordCreate.run('failed', null, null, row.seq, stage.layer);
          return conflict;
        }
      } else {
        const parent = findLayer.get(row.seq, 'project');
        if (parent.read_status !== 'disabled' || parent.read_revision !== parentRead) return false;
      }
      requireValue(!pendingOther.get(row.company, row.account_id, row.edition, row.seq),
        '该户同版还有待核实或待清理的创建请求', 409);
      claimCreate.run(row.seq, stage.layer);
      return true;
    });
    requireValue(typeof claimed !== 'string', claimed, 409);
    if (!claimed) return;
    const atDispatch = {
      ...options,
      checkAllowed: async context => {
        if (await options.checkAllowed(context) !== true ||
            find.get(row.request_id).cleanup_requested_at !== null ||
            findLayer.get(row.seq, stage.layer).create_status !== 'submitting') return false;
        if (stage.layer === 'project') return true;
        const parent = findLayer.get(row.seq, 'project');
        return parent.read_status === 'disabled' && parent.read_revision === parentRead;
      },
    };
    let recorded;
    const recordCreateReceipt = receipt => {
      if (receipt?.status === 'created' && saveCreate(row, request, receipt, 'create_response')) recorded = receipt;
    };
    const reply = await platformCall('createLayer', atDispatch, 'create', {...request, prepared: plan, recordCreateReceipt});
    if (reply !== recorded) saveCreate(row, request, reply, 'create_response');
  }

  async function create(input, options = {}) {
    const intent = intentOf(input);
    const expectedTestCleanupGeneration = intent.purpose === 'test' ?
      options.expectedTestCleanupGeneration ?? testCleanupGeneration(intent) : null;
    const sameIntent = row => requireValue(matches(intentFrom(row), intent, ['anchorId', ...scopeKeys, ...templateKeys,
      'purpose', 'sessionId']), '创建请求 ID 已绑定其他主播、账户、版本、模板或场次', 409);
    const previous = find.get(intent.requestId);
    if (previous) sameIntent(previous);
    await authorize(options, 'create', intent);
    const row = transaction(db, () => {
      const current = find.get(intent.requestId);
      if (current) {
        sameIntent(current);
        return current;
      }
      requireValue(!hasVerifiedStage(intent), duplicateStageMessage, 409);
      add.run(intent.requestId, intent.anchorId, intent.company, intent.accountId, intent.edition, intent.templateId,
        JSON.stringify(intent.templateRevision), intent.purpose, intent.sessionId, now(), expectedTestCleanupGeneration);
      return find.get(intent.requestId);
    });
    if (row.verified_at === null && row.cleanup_requested_at === null) {
      const plan = row.source_ids === null ? await prepare(row, intent, options) : null;
      let parentRead;
      for (const layer of findLayers.all(row.seq)) {
        const current = find.get(intent.requestId);
        if (current.cleanup_requested_at !== null) break;
        if (layer.create_status === 'submitting') await reconcileCreate(current, layer, options);
        if (layer.create_status === 'ready') {
          const preparedPlan = plan ?? await prepare(current, intent, options);
          if (!preparedPlan) break;
          await sendCreate(current, layer, parentRead, preparedPlan, options);
        }
        const ticket = await probe(current, findLayer.get(row.seq, layer.layer), options);
        const read = findLayer.get(row.seq, layer.layer);
        if (read.read_status !== 'disabled' || read.read_revision !== ticket) break;
        if (layer.layer === 'project') parentRead = ticket;
      }
    }
    await authorize(options, 'create', intent);
    return present(find.get(intent.requestId));
  }

  function saveDelete(row, request, attempt, reply, source) {
    const receipt = receiptOf(reply, request, source);
    if (!receipt || receipt.id !== request.id) return;
    const auditId = label(receipt.platformRequestId) ? receipt.platformRequestId : null;
    let status = 'submitting';
    if (['acknowledged', 'accepted', 'deleted'].includes(receipt.status)) status = 'accepted';
    if (['not_sent', 'rejected'].includes(receipt.status)) status = 'failed';
    recordDelete.run(status, auditId, row.seq, request.layer, attempt);
  }

  async function reconcileDelete(row, stage, options) {
    if (stage.delete_status !== 'submitting' || typeof platform.reconcileDelete !== 'function') return;
    const request = objectRequest(row, stage, 'delete', options.signal);
    await authorize(options, 'reconcile_delete', request);
    const reply = await platformCall('reconcileDelete', options, 'reconcile_delete', request);
    saveDelete(row, request, stage.delete_attempt, reply, 'request_receipt');
  }

  async function sendDelete(row, stage, readRevision, options) {
    const needsEmptyParent = row.edition === 'marketing' && stage.layer === 'project';
    const attempt = stage.delete_attempt + 1;
    const request = {...objectRequest(row, {...stage, delete_attempt: attempt, delete_receipt_id: null}, 'delete', options.signal),
      requireEmptyChildren: needsEmptyParent};
    const currentRead = fresh => fresh.read_revision === readRevision &&
      ['enabled', 'disabled'].includes(fresh.read_status) && (!needsEmptyParent || fresh.children_empty === 1);
    await authorize(options, 'delete', request);
    const claimed = transaction(db, () => {
      const fresh = findLayer.get(row.seq, stage.layer);
      if (!currentRead(fresh) || fresh.delete_attempt !== stage.delete_attempt ||
          !['ready', 'failed'].includes(fresh.delete_status)) return false;
      claimDelete.run(attempt, row.seq, stage.layer);
      return true;
    });
    if (!claimed) return false;
    const atDispatch = {...options, checkAllowed: async context => {
      if (await options.checkAllowed(context) !== true) return false;
      const fresh = findLayer.get(row.seq, stage.layer);
      return fresh.delete_attempt === attempt && fresh.delete_status === 'submitting' && currentRead(fresh);
    }};
    const reply = await platformCall('deleteLayer', atDispatch, 'delete', request);
    saveDelete(row, request, attempt, reply, 'delete_response');
    return true;
  }

  function sealCleanup(row) {
    if (row.cleanup_requested_at === null || row.cleaned_at !== null) return;
    transaction(db, () => {
      if (pendingLayers.get(row.seq)) return;
      completeCleanup.run(now(), row.seq);
    });
  }

  function closeProjectOnly(row, revision, confirm) {
    return transaction(db, () => {
      const current = find.get(row.request_id);
      const project = findLayer.get(row.seq, 'project'), child = findLayer.get(row.seq, 'promotion');
      if (current.purpose !== 'production' || current.edition !== 'marketing' || current.origin_session_id === null ||
          current.cleanup_requested_at !== null || current.frozen_session_id !== null || current.verified_at !== null ||
          project?.read_revision !== revision || project.create_status !== 'received' || project.read_status !== 'disabled' ||
          project.children_empty !== 1 || !positiveFen(project.budget_fen) || !['ready', 'failed'].includes(child?.create_status) ||
          child.object_id !== null || child.create_receipt_id !== null || project.delete_attempt || child.delete_attempt ||
          confirm(project.object_id, project.budget_fen, project.read_at) !== true) return null;
      if (child.create_status === 'ready') recordCreate.run('failed', null, null, row.seq, 'promotion');
      db.prepare('INSERT OR IGNORE INTO closed_ad_project_only VALUES(?,?,?)').run(row.seq, project.object_id, project.read_at);
      return {...present(current), status: 'project_only', error: null};
    });
  }

  async function inspect(input, options = {}) {
    const row = scoped(input);
    await authorize(options, 'inspect', intentFrom(row));
    if (row.cleaned_at === null) {
      let projectRead;
      for (const layer of findLayers.all(row.seq)) {
        await reconcileCreate(row, layer, options);
        await reconcileDelete(row, layer, options);
        const revision = await probe(row, findLayer.get(row.seq, layer.layer), options);
        if (layer.layer === 'project') projectRead = revision;
      }
      sealCleanup(row);
      await authorize(options, 'inspect', intentFrom(row));
      if (projectRead && typeof options.confirmProjectOnly === 'function') {
        const closed = closeProjectOnly(row, projectRead, options.confirmProjectOnly);
        if (closed) return closed;
      }
    }
    return present(find.get(row.request_id));
  }

  async function cleanup(input, options = {}) {
    const initial = scoped(input), intent = intentFrom(initial);
    await authorize(options, 'cleanup', intent);
    const row = beginCleanup.get(now(), initial.seq);
    if (row.cleaned_at !== null) return present(row);
    for (const stage of findLayers.all(row.seq).reverse()) {
      await reconcileCreate(row, stage, options);
      await reconcileDelete(row, stage, options);
      const layer = findLayer.get(row.seq, stage.layer);
      if (layer.create_status === 'submitting') break;
      if (!layer.object_id || layer.delete_status === 'verified') continue;
      const ticket = await probe(row, layer, options);
      if (findLayer.get(row.seq, layer.layer).delete_status === 'verified') continue;
      if (!['ready', 'failed'].includes(layer.delete_status)) break;
      if (!ticket || !await sendDelete(row, layer, ticket, options)) break;
      await probe(row, findLayer.get(row.seq, layer.layer), options);
      if (findLayer.get(row.seq, layer.layer).delete_status !== 'verified') break;
    }
    sealCleanup(row);
    await authorize(options, 'cleanup', intent);
    return present(find.get(row.request_id));
  }

  async function freezeForSession(input, options = {}) {
    const row = scoped(input), {sessionId, expectedBudgetFen} = input;
    requireValue(label(sessionId), '需要当前直播场次 ID');
    requireValue(expectedBudgetFen === undefined || positiveFen(expectedBudgetFen), '本场授权的项目日预算须为正整数分');
    const request = {...intentFrom(row), sessionId, expectedBudgetFen};
    const checkBudget = actual => requireValue(expectedBudgetFen === undefined || actual === expectedBudgetFen,
      '项目日预算与本场授权金额不符', 409);
    function existingProof(current) {
      const allowed = current.purpose === 'production' && current.cleanup_requested_at === null &&
        (current.origin_session_id === null || current.origin_session_id === sessionId) &&
        (current.frozen_session_id === null || current.frozen_session_id === sessionId);
      requireValue(allowed, '该请求没有可冻结到本场的正式广告', 409);
      requireValue(current.origin_session_id !== null || expectedBudgetFen !== undefined, '本场尚未授权该备单的项目日预算', 409);
      if (current.frozen_session_id === null) return null;
      const proof = present(current, true);
      checkBudget(proof.budgetFen);
      return proof;
    }
    await authorize(options, 'freeze', request);
    const before = find.get(row.request_id);
    const existing = existingProof(before);
    if (existing) return existing;
    requireValue(before.verified_at !== null, '该请求尚未核实各层停用状态', 409);
    const checks = new Map();
    const scopedOptions = {...options, checkAllowed: context => options.checkAllowed({...context, sessionId, expectedBudgetFen})};
    for (const layer of findLayers.all(row.seq)) checks.set(layer.layer, await probe(row, layer, scopedOptions));
    await authorize(options, 'freeze', request);
    return transaction(db, () => {
      const current = find.get(row.request_id);
      const concurrent = existingProof(current);
      if (concurrent) return concurrent;
      const layers = findLayers.all(row.seq);
      requireValue(current.verified_at !== null && layers.every(layer => checks.get(layer.layer) === layer.read_revision &&
        layer.read_status === 'disabled') && positiveFen(layers[0].budget_fen), '本次停用状态或项目日预算仍待核实，无法冻结', 409);
      checkBudget(layers[0].budget_fen);
      db.prepare('UPDATE closed_ad_layers SET frozen_read_at=read_at,frozen_budget_fen=budget_fen WHERE operation_seq=?').run(row.seq);
      const saved = db.prepare('UPDATE closed_ad_operations SET frozen_session_id=? WHERE seq=? RETURNING *')
        .get(sessionId, row.seq);
      return present(saved, true);
    });
  }

  function list({anchorId, company = null, accountId = null, edition = null, limit = 50} = {}) {
    requireValue(label(anchorId), '需要有效的主播 ID');
    requireValue((company === null || companies.includes(company)) && (accountId === null || platformId(accountId)) &&
      (edition === null || typeof edition === 'string' && Object.hasOwn(routes, edition)), '广告查询范围无效');
    requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, '查询条数须为 1 至 100');
    return listRows.all(anchorId, company, company, accountId, accountId, edition, edition, limit).map(row => present(row));
  }

  function frozenForSession({anchorId, company, accountId, sessionId, edition = null} = {}) {
    requireValue(label(anchorId) && companies.includes(company) && platformId(accountId) && label(sessionId), '场次或广告账户无效');
    requireValue(edition === null || typeof edition === 'string' && Object.hasOwn(routes, edition), '广告版本无效');
    return frozen.all(anchorId, company, accountId, sessionId, edition, edition).map(row => present(row, true));
  }

  function testExclusions(input) {
    const {company, accountId, edition} = targetOf(input);
    // data_version tracks other connections. total_changes also sees writes on this connection.
    // Never publish or reuse an uncommitted view (including one later rolled back).
    const cacheable = !db.isTransaction;
    const key = company + '/' + accountId + '/' + edition;
    if (cacheable) {
      const {data_version, writes} = ledgerVersion.get();
      if (data_version !== cachedVersion || writes !== cachedWrites) {
        exclusionCache.clear();
        cachedIds = 0;
        cachedVersion = data_version;
        cachedWrites = writes;
      }
      const hit = exclusionCache.get(key);
      if (hit) return {projectIds: hit.projectIds.slice(), promotionIds: hit.promotionIds.slice(), blocked: hit.blocked};
    }
    const projects = new Set(), promotions = new Set();
    let blocked = false;
    for (const [layer, id, status] of testLayers.all(company, accountId, edition)) {
      if (id) (layer === 'project' ? projects : promotions).add(id);
      blocked ||= status === 'submitting';
    }
    const value = {projectIds: [...projects], promotionIds: [...promotions], blocked};
    const size = projects.size + promotions.size;
    if (cacheable && exclusionCache.size < 256 && cachedIds + size <= 32_768) {
      exclusionCache.set(key, {projectIds: value.projectIds.slice(), promotionIds: value.promotionIds.slice(), blocked});
      cachedIds += size;
    }
    return value;
  }

  function testObjectConflict(input, projectId, promotionId) {
    return testConflict.get({...targetOf(input), projectId: typeof projectId === 'string' ? projectId : null,
      promotionId: typeof promotionId === 'string' ? promotionId : null}).reason;
  }

  function pendingAutonomous({anchorId, company, accountId, edition}) {
    const row = pendingAutonomousRow.get(anchorId, company, accountId, edition);
    return row ? present(row) : null;
  }

  return {create, get: input => present(scoped(input)), inspect, cleanup, list, pendingAutonomous, freezeForSession, frozenForSession,
    testExclusions, testObjectConflict, testCleanupGeneration, close: () => db.close()};
}
