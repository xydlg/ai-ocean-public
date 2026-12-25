import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {checkGuardAuthorization, checkManagedCommand} from './control-project.mjs';
import {approvedLimits, increaseUsage} from './managed-limits.mjs';

const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const hasMetadata = record => ['deadlineAt', 'policyVersion', 'approvalDigest', 'evidence'].some(k => Object.hasOwn(record, k));
const validApproval = ({deadlineAt, policyVersion, approvalDigest, evidence}) =>
  validTime(deadlineAt) && digest(policyVersion) && digest(approvalDigest) && Boolean(evidence?.before);
const active = "state IN ('pending','accepted','uncertain')";
const adjustment = "json_extract(evidence,'$.source') IN (?,?) AND json_extract(command,'$.enabled') IS NULL";
const review = `(${active} OR state='rejected' AND phase='sent' AND reviewRecord IS NULL)`;
const notSent = new Set(['{"notSent":true}', '{"notSent":true,"reason":"deadline"}']);
const officialId = value => typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value) && /[a-z0-9]/iu.test(value);

function submission(tenant, row) {
  if (row?.phase !== 'sent' || !validTime(row.sentAt) || row.sentAt < row.createdAt ||
      row.sentAt >= row.deadlineAt || row.sentAt > row.updatedAt || !digest(row.approvalDigest) ||
      !row.command || !row.evidence || !row.submission) return null;
  const command = JSON.parse(row.command), proof = JSON.parse(row.submission);
  const objectId = command.layer === 'project' ? command.projectId : command.id;
  if (!id(objectId) || proof?.objectId !== objectId || proof.code !== 0 || row.commandHash !== fingerprint(command) ||
      command.evidenceHash !== bindEvidence(command, JSON.parse(row.evidence)).evidenceHash) return null;
  const orgbravo = tenant === 'orgbravo';
  const officialRequestId = orgbravo ? proof.officialRequestId : proof.requestId;
  const accepted = orgbravo ? proof.ok : proof.accepted;
  const implicit = proof.implicit === true && accepted === true && command.edition === 'task';
  if (!officialId(officialRequestId) || typeof accepted !== 'boolean' ||
      Object.keys(proof).length !== (orgbravo ? 4 : 5) + Number(implicit) || !orgbravo && !digest(proof.responseHash)) return null;
  return {accepted, officialRequestId};
}

function confirmedRejection(tenant, row) {
  return row?.state === 'rejected' && !row.reviewRecord && submission(tenant, row)?.accepted === false;
}

function unresolvedRejection(tenant, row) {
  return row?.state === 'rejected' && row.phase === 'sent' && !row.reviewRecord && !confirmedRejection(tenant, row);
}

function attribution(tenant, row) {
  if (!row || row.sentAt == null) return {};
  if (row.reviewRecord) return {attribution: 'manual', manualReview: JSON.parse(row.reviewRecord)};
  const result = submission(tenant, row);
  const verified = row.state === 'verified' && row.verification && result?.accepted && matchesSubmission(row);
  return {attribution: verified ? 'official' : 'unknown', ...(result && {platform: result})};
}

function matchesSubmission(row) {
  const command = JSON.parse(row.command);
  const {observedAt, source, value} = JSON.parse(row.verification) ?? {};
  if (JSON.parse(row.submission).implicit || value?.projectId !== command.projectId ||
      !validTime(observedAt) || observedAt < row.sentAt || observedAt > row.updatedAt ||
      !['center','gateway'].includes(source)) return false;
  const field = ['enabled','budgetFen','bidFen','rate'].find(key => Object.hasOwn(command, key));
  const actual = command.layer === 'project' && command.edition === 'marketing' ? 'parentEnabled' : field;
  return !!field && value[actual] === command[field];
}

function checkKey({requestId, step}) {
  if (!id(requestId) || ![1, 2].includes(step)) throw new TypeError('调控请求号或步骤无效');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function bindEvidence(command, evidence) {
  const evidenceHash = createHash('sha256').update(JSON.stringify(canonical(evidence))).digest('hex');
  return {...command, evidenceHash};
}

function fingerprint(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new TypeError('调控命令无效');
  const fields = Object.keys(command).sort();
  if (!fields.length || fields.some(key => {
    const value = command[key];
    return typeof value !== 'string' && typeof value !== 'boolean' && !Number.isSafeInteger(value);
  })) throw new TypeError('调控命令须为不含运行时对象的标量字段');
  return createHash('sha256').update(JSON.stringify(command, fields)).digest('hex');
}

function encoded(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
    throw new TypeError('调控证据无效');
  }
  const json = JSON.stringify(value, (key, field) => {
    if (/^(?:.*(?:token|secret)|(?:proxy-)?authorization|password|(?:set-)?cookie|api[_-]?key)$/iu.test(key)) {
      throw new TypeError('回执禁止包含凭据');
    }
    if (field === undefined || typeof field === 'function' || typeof field === 'symbol' ||
        typeof field === 'number' && !Number.isFinite(field)) throw new TypeError('调控证据无法完整序列化');
    return field;
  });
  if (Buffer.byteLength(json) > 256 * 1024) throw new TypeError('调控证据过大');
  return json;
}

function conflict() {
  throw Object.assign(new Error('调控请求与原操作或当前回执状态不符'), {status: 409, kind: 'uncertain'});
}

function requireProof(row, state, receipt, now) {
  if (!row.phase || row.phase === 'legacy' || state === 'uncertain') return;
  if (!receipt) conflict();
  if (state !== 'verified') return;
  const {source, observedAt, value} = receipt;
  if (!['center', 'gateway'].includes(source) || !validTime(row.sentAt) || !validTime(observedAt) ||
      observedAt < row.sentAt || observedAt > now || !value || typeof value !== 'object' ||
      Array.isArray(value) || !Object.keys(value).length) conflict();
}

function match(row, {command, evidence, deadlineAt, policyVersion, approvalDigest}) {
  if (!row) return;
  if (command !== undefined && row.commandHash && fingerprint(command) !== row.commandHash) conflict();
  if (evidence !== undefined && command?.evidenceHash !== bindEvidence(command, evidence).evidenceHash) conflict();
  if (approvalDigest !== undefined && approvalDigest !== row.approvalDigest) conflict();
  if (!row.commandHash) return;
  if (deadlineAt !== undefined && deadlineAt !== row.deadlineAt ||
      policyVersion !== undefined && policyVersion !== row.policyVersion) conflict();
}

function summary(row) {
  if (!row) return null;
  const {phase, createdAt, updatedAt} = row;
  const state = phase === 'cancelled' ? 'cancelled' : row.reviewRecord ? 'resolved' : row.state;
  return {state, phase: phase ?? 'legacy', createdAt, updatedAt};
}

function describe(row, tenant) {
  if (!row) return null;
  const {requestId, step, deadlineAt, policyVersion, approvalDigest, sentAt} = row;
  return {...summary(row), requestId, step, deadlineAt, policyVersion, approvalDigest, sentAt, ...attribution(tenant, row),
    ...(row.transportAt != null && {transportAt: row.transportAt}),
    ...(row.observation && {observation: JSON.parse(row.observation)}),
    ...(unresolvedRejection(tenant, row) && {rejectionConfirmed: false}),
    command: JSON.parse(row.command), evidence: JSON.parse(row.evidence),
    submission: JSON.parse(row.submission), receipt: JSON.parse(row.verification ?? row.submission)};
}

function initialize(db, tenant) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS control_ledger_owner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), tenant TEXT NOT NULL, caller TEXT NOT NULL
    ) STRICT;
  `);
  const caller = 'ai-ocean-' + tenant;
  db.prepare('INSERT OR IGNORE INTO control_ledger_owner VALUES(1,?,?)').run(tenant, caller);
  if (!db.prepare('SELECT 1 FROM control_ledger_owner WHERE tenant=? AND caller=?').get(tenant, caller)) {
    throw new Error('调控账本企业或调用方不匹配');
  }
  // 主表保持六列，旧版本回退后仍能识别同一请求号及步骤。
  db.exec(`
    CREATE TABLE IF NOT EXISTS control_receipt (
      requestId TEXT NOT NULL,
      step INTEGER NOT NULL CHECK(step IN (1, 2)),
      commandHash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending', 'accepted', 'rejected', 'uncertain', 'verified')),
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY(requestId, step)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS control_receipt_detail (
      requestId TEXT NOT NULL,
      step INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('reserved','sending','sent','cancelled','legacy')),
      command TEXT, evidence TEXT, deadlineAt INTEGER, policyVersion TEXT, approvalDigest TEXT,
      holder TEXT, sendBefore INTEGER, sentAt INTEGER, submission TEXT, verification TEXT,
      PRIMARY KEY(requestId,step),
      FOREIGN KEY(requestId,step) REFERENCES control_receipt(requestId,step)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS control_pending ON control_receipt(requestId,step) WHERE ${active};
    CREATE INDEX IF NOT EXISTS control_expiry ON control_receipt_detail(sendBefore) WHERE phase='reserved';
    CREATE INDEX IF NOT EXISTS control_room ON control_receipt_detail(json_extract(evidence,'$.roomId'));
    CREATE INDEX IF NOT EXISTS control_account_sent ON control_receipt_detail(json_extract(command,'$.accountId'),sentAt);
    CREATE INDEX IF NOT EXISTS control_guard ON control_receipt_detail(json_extract(evidence,'$.guard.grantId'));
    CREATE TABLE IF NOT EXISTS control_receipt_observation (
      requestId TEXT NOT NULL, step INTEGER NOT NULL, observation TEXT NOT NULL,
      PRIMARY KEY(requestId,step), FOREIGN KEY(requestId,step) REFERENCES control_receipt(requestId,step)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS control_receipt_delivery (
      requestId TEXT NOT NULL, step INTEGER NOT NULL, transportAt INTEGER NOT NULL,
      PRIMARY KEY(requestId,step), FOREIGN KEY(requestId,step) REFERENCES control_receipt(requestId,step)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS control_receipt_review (
      requestId TEXT NOT NULL, step INTEGER NOT NULL, reviewRecord TEXT NOT NULL,
      PRIMARY KEY(requestId,step), FOREIGN KEY(requestId,step) REFERENCES control_receipt(requestId,step)
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS control_review_id ON control_receipt_review(json_extract(reviewRecord,'$.reviewId'));
    CREATE UNIQUE INDEX IF NOT EXISTS control_review_record ON control_receipt_review(json_extract(reviewRecord,'$.officialRecord'));
  `);
  // 旧网关在已取得发送许可、但尚未提交时把两种本机证明存入了拒绝回执。
  db.prepare(`UPDATE control_receipt_detail SET phase='cancelled',holder=NULL,sentAt=NULL
    WHERE phase='sent' AND submission IN (?,?) AND verification IS NULL AND sentAt IS NOT NULL
      AND length(approvalDigest)=64 AND approvalDigest NOT GLOB '*[^0-9a-f]*'
      AND NOT EXISTS (SELECT 1 FROM control_receipt_delivery d WHERE d.requestId=control_receipt_detail.requestId
        AND d.step=control_receipt_detail.step)
      AND EXISTS (SELECT 1 FROM control_receipt r WHERE r.requestId=control_receipt_detail.requestId
        AND r.step=control_receipt_detail.step AND r.state='rejected' AND length(r.commandHash)=64)`).run(...notSent);
}

export function openControlLedger(path) {
  return openTenantLedger('orgbravo', path);
}

export function openTenantLedger(tenant, path) {
  if (!['orgbravo', 'orgalpha'].includes(tenant)) throw new TypeError('调控企业无效');
  const db = new DatabaseSync(path, {timeout: 1_000});
  const holder = randomUUID();
  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    if (!db.location()) throw new TypeError('调控账本必须使用持久化文件');
    db.exec('PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON; PRAGMA foreign_keys=ON');
    atomic(() => initialize(db, tenant));
    const view = `SELECT * FROM control_receipt LEFT JOIN control_receipt_detail USING(requestId,step)
      LEFT JOIN control_receipt_review USING(requestId,step) LEFT JOIN control_receipt_observation USING(requestId,step)
      LEFT JOIN control_receipt_delivery USING(requestId,step)`;
    const read = db.prepare(view + ' WHERE requestId=? AND step=?');
    const pending = db.prepare(view + ' WHERE ' + review + ' ORDER BY createdAt,requestId,step');
    const pendingRead = db.prepare(view + ` WHERE ${review} AND phase IN ('sending','sent') AND sentAt<=? AND updatedAt<=?
        AND json_extract(command,'$.accountId')=?`);
    const busy = db.prepare(view + ` WHERE ${review}
      AND (requestId<>? OR step<>?) AND (
        (command IS NULL AND ?) OR
        (json_extract(command,'$.accountId')=? AND json_extract(command,'$.projectId')=?)
      )`);
    const insert = db.prepare('INSERT INTO control_receipt VALUES(?,?,?,?,?,?)');
    const save = db.prepare(`INSERT INTO control_receipt_detail
      (requestId,step,phase,command,evidence,deadlineAt,policyVersion,approvalDigest,holder,sendBefore)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    const update = db.prepare('UPDATE control_receipt SET state=?,updatedAt=? WHERE requestId=? AND step=?');
    const sending = db.prepare(`UPDATE control_receipt_detail SET phase='sending',sentAt=?
      WHERE requestId=? AND step=?`);
    const sent = db.prepare(`UPDATE control_receipt_detail SET phase='sent',submission=?,holder=NULL
      WHERE requestId=? AND step=?`);
    const verify = db.prepare(`INSERT INTO control_receipt_detail(requestId,step,phase,verification)
      VALUES(?,?,'legacy',?) ON CONFLICT(requestId,step) DO UPDATE SET
      phase=CASE WHEN phase='legacy' THEN 'legacy' ELSE 'sent' END,verification=excluded.verification,holder=NULL`);
    const cancelled = db.prepare(`UPDATE control_receipt_detail SET phase='cancelled',holder=NULL
      WHERE requestId=? AND step=?`);
    const elapsed = db.prepare(`SELECT requestId,step FROM control_receipt_detail
      WHERE phase='reserved' AND sendBefore<=?`);
    const unsent = db.prepare(`UPDATE control_receipt_detail SET phase='cancelled',holder=NULL,sentAt=NULL,submission=?
      WHERE requestId=? AND step=?`);
    const saveObservation = db.prepare(`INSERT INTO control_receipt_observation VALUES(?,?,?)
      ON CONFLICT(requestId,step) DO UPDATE SET observation=excluded.observation
      WHERE json_extract(observation,'$.observedAt')<=json_extract(excluded.observation,'$.observedAt')`);
    const saveReview = db.prepare('INSERT OR IGNORE INTO control_receipt_review VALUES(?,?,?)');
    const saveDelivery = db.prepare('INSERT INTO control_receipt_delivery VALUES(?,?,?)');

    function requireFree(requestId, step, modern, command) {
      for (const row of busy.iterate(requestId, step, Number(modern), command.accountId, command.projectId)) {
        if (!confirmedRejection(tenant, row)) conflict();
      }
    }

    function cancelReserved({requestId, step}, now) {
      update.run('rejected', now, requestId, step);
      cancelled.run(requestId, step);
    }

    function expire(now) {
      for (const row of elapsed.all(now)) cancelReserved(row, now);
    }

    function expireDue() {
      if (elapsed.get(Date.now())) atomic(() => expire(Date.now()));
    }

    function find(input) {
      checkKey(input);
      const row = read.get(input.requestId, input.step);
      match(row, input);
      return row;
    }

    function current(input) {
      const row = find(input);
      if (row?.phase !== 'reserved' || Date.now() < row.sendBefore) return row;
      return atomic(() => {
        expire(Date.now());
        return find(input);
      });
    }

    function lookup(input) {
      if (input.command && input.now !== undefined && !hasMetadata(input)) {
        checkKey(input);
        const row = read.get(input.requestId, input.step);
        if (row && !row.phase) {
          const {state, createdAt, updatedAt} = row;
          return {state, createdAt, updatedAt};
        }
      }
      return summary(current(input));
    }

    function receipt({requestId, step, approvalDigest}) {
      if (!digest(approvalDigest)) conflict();
      const row = current({requestId, step, approvalDigest});
      if (row?.phase === 'cancelled' && (row.sentAt !== null || row.transportAt !== null || row.state !== 'rejected' || row.verification !== null ||
          row.submission !== null && !notSent.has(row.submission))) conflict();
      const {state: stored, createdAt, updatedAt} = summary(row) ?? {state: 'missing', createdAt: null, updatedAt: null};
      const cause = attribution(tenant, row);
      const state = unresolvedRejection(tenant, row) || stored === 'accepted' && !cause.platform?.accepted ? 'uncertain' : stored;
      return {version: 2, requestId, step, approvalDigest, state, createdAt, updatedAt,
        sentAt: row?.sentAt ?? null, rejectionConfirmed: confirmedRejection(tenant, row), ...cause,
        ...(row?.transportAt != null && {transportAt: row.transportAt})};
    }

    function hasPendingRead(accountId, startedAt) {
      if (!id(accountId) || !validTime(startedAt)) return false;
      for (const row of pendingRead.iterate(startedAt, startedAt, accountId)) {
        if (!confirmedRejection(tenant, row)) return true;
      }
      return false;
    }

    function verification(input) {
      const row = find(input);
      if (row?.state !== 'verified' || row.phase !== 'sent' || !row.verification || !row.commandHash) conflict();
      return describe(row, tenant);
    }

    function listPending() {
      expireDue();
      return pending.all().filter(row => !confirmedRejection(tenant, row)).map(row => describe(row, tenant));
    }

    function checkParent(input, now, modern) {
      const {requestId, command, evidence, policyVersion, approvalDigest} = input;
      const first = read.get(requestId, 1);
      if (first?.state !== 'verified' || first.updatedAt > now || now - first.createdAt >= 60_000 ||
          command.edition !== 'marketing' || command.layer !== 'project' || command.enabled !== true ||
          first.commandHash !== fingerprint({...command, layer: 'promotion'})) conflict();
      if (!modern && first.phase && first.phase !== 'legacy') conflict();
      if (modern && (attribution(tenant, first).attribution !== 'official' ||
          first.policyVersion !== policyVersion || first.approvalDigest !== approvalDigest ||
          evidence.confirmParentId !== command.projectId || evidence.source !== 'manual' ||
          evidence.layers?.length !== 2 || evidence.layers[0] !== 'promotion' || evidence.layers[1] !== 'project')) conflict();
      return first.createdAt + 60_000;
    }

    const adjustments = db.prepare(`SELECT command,commandHash,evidence,sentAt,state,phase,submission,approvalDigest,
      createdAt,updatedAt,deadlineAt,reviewRecord
      FROM control_receipt_detail JOIN control_receipt USING(requestId,step)
      LEFT JOIN control_receipt_review USING(requestId,step)
      WHERE (phase='reserved' OR sentAt IS NOT NULL) AND (requestId<>? OR step<>?)
      AND (json_extract(command,'$.accountId')=? AND (state<>'verified' AND reviewRecord IS NULL OR sentAt>=?) OR json_extract(evidence,'$.roomId')=?)
      AND ${adjustment}`);
    const grant = db.prepare(view + " WHERE json_extract(evidence,'$.guard.grantId')=?");

    function checkGrant({command, evidence, policyVersion}) {
      if (!evidence.guard) return;
      for (const row of grant.iterate(evidence.guard.grantId)) {
        const original = JSON.parse(row.evidence), target = JSON.parse(row.command);
        if (row.state !== 'verified' || row.phase !== 'sent' || row.policyVersion !== policyVersion ||
            original.source !== 'trial' || evidence.source !== 'safety' || target.enabled !== true ||
            !isDeepStrictEqual(JSON.parse(row.verification)?.value, evidence.before) ||
            !['accountId', 'edition', 'projectId', 'id', 'layer'].every(key => target[key] === command[key]) ||
            !isDeepStrictEqual({...original, source: 'safety', before: {...original.before, enabled: true}}, evidence)) conflict();
      }
    }

    function checkQuota(input, policy, at) {
      checkGuardAuthorization(policy, input, at);
      if (!checkManagedCommand(policy, input)) return;
      const {roomId, source} = input.evidence;
      const sources = policy.manualLimits ? [source, source] : ['managed', 'manual'];
      const midnight = Math.floor((at + 28_800_000) / 86_400_000) * 86_400_000 - 28_800_000;
      const used = increaseUsage();
      for (const row of adjustments.iterate(input.requestId, input.step, input.command.accountId, midnight, roomId, ...sources)) {
        if (confirmedRejection(tenant, row)) continue;
        const command = JSON.parse(row.command), evidence = JSON.parse(row.evidence);
        used.add(evidence.roomId, command.accountId, command, evidence.before,
          row.state !== 'verified' && !row.reviewRecord || row.sentAt >= midnight);
      }
      const left = used.remaining(approvedLimits(policy, input.evidence, input.command.accountId).managedLimits, roomId, input.command.accountId);
      checkManagedCommand(policy, input, left);
    }

    function reserve(input, policy) {
      const {requestId, step, command, evidence, deadlineAt, policyVersion, approvalDigest, now} = input;
      checkKey(input);
      if (!validTime(now)) throw new TypeError('调控时间无效');
      const hash = fingerprint(command);
      const modern = hasMetadata(input);
      if (modern && (!validApproval(input) || !id(command.accountId) || !id(command.projectId) || !id(command.id) ||
          command.evidenceHash !== bindEvidence(command, evidence).evidenceHash)) {
        throw new TypeError('调控对象、证据、截止时间或审批信息无效');
      }
      const commandJson = modern && encoded(command);
      const evidenceJson = modern && encoded(evidence);
      return atomic(() => {
        const at = modern ? Math.max(now, Date.now()) : now;
        expire(at);
        const existing = find(input);
        if (existing) {
          const {state, phase} = summary(existing);
          return {fresh: false, state, ...(modern && {phase})};
        }
        const parentLimit = step === 2 ? checkParent(input, at, modern) : Infinity;
        requireFree(requestId, step, modern, command);
        if (modern && (at >= deadlineAt || deadlineAt > now + 10_000)) conflict();
        if (modern) {
          checkQuota(input, policy, at);
          checkGrant(input);
        }
        insert.run(requestId, step, hash, 'pending', at, at);
        if (modern) save.run(requestId, step, 'reserved', commandJson, evidenceJson, deadlineAt,
          policyVersion, approvalDigest, holder, Math.min(deadlineAt, parentLimit));
        return {fresh: true, state: 'pending', ...(modern && {phase: 'reserved'})};
      });
    }

    function markSending(input, policy) {
      const {requestId, step, now, command} = input;
      if (!validTime(now) || !command) throw new TypeError('调控发送参数无效');
      if (!validApproval(input)) conflict();
      const permit = atomic(() => {
        const row = find(input);
        if (row?.phase !== 'reserved' || row.state !== 'pending' || row.holder !== holder) conflict();
        const at = Math.max(now, Date.now());
        expire(at);
        if (at >= row.sendBefore) return null;
        if (at < row.updatedAt) conflict();
        requireFree(requestId, step, true, command);
        checkQuota(input, policy, at);
        sending.run(at, requestId, step);
        update.run('pending', at, requestId, step);
        return {sentAt: at, sendBefore: row.sendBefore};
      });
      if (!permit) conflict();
      if (Date.now() >= permit.sendBefore) {
        settle({...input, state: 'rejected', now: Date.now(), receipt: {notSent: true, reason: 'deadline'}});
        conflict();
      }
      return {state: 'pending', phase: 'sending', sentAt: permit.sentAt};
    }

    function recordDelivery(input) {
      const {requestId, step, now} = input;
      return atomic(() => {
        const row = find(input);
        if (!validTime(now) || row?.phase !== 'sending' || row.state !== 'pending' || row.holder !== holder ||
            !digest(input.approvalDigest) || !input.command || !input.evidence || now < row.updatedAt ||
            row.transportAt !== null) conflict();
        saveDelivery.run(requestId, step, now);
        update.run('pending', now, requestId, step);
      });
    }

    function track(input) {
      let proof, failed = false;
      const observer = {
        delivered() {
          try { recordDelivery({...input, now: Date.now()}); }
          catch { failed = true; }
        },
        capture(receipt) { proof = receipt; },
      };
      return {observer, result() {
        if (failed) conflict();
        return proof;
      }, preserve() {
        const accepted = tenant === 'orgbravo' ? proof?.ok : proof?.accepted;
        const state = failed || typeof accepted !== 'boolean' ? 'uncertain' : accepted ? 'accepted' : 'rejected';
        settle({...input, now: Date.now(), state, receipt: proof ?? {unconfirmed: true}});
      }};
    }

    function cancel(input) {
      const {requestId, step, now, approvalDigest} = input;
      if (!validTime(now) || approvalDigest !== undefined && !digest(approvalDigest)) {
        throw new TypeError('调控取消参数无效');
      }
      return atomic(() => {
        const row = find(input);
        if (!row) {
          insert.run(requestId, step, '', 'rejected', now, now);
          save.run(requestId, step, 'cancelled', null, null, null, null, approvalDigest ?? null, null, null);
        } else if (row.phase === 'reserved') {
          cancelReserved(row, Math.max(now, row.updatedAt));
        }
        return summary(read.get(requestId, step));
      });
    }

    function observe(input) {
      const {requestId, step, now, observed, expectedUpdatedAt} = input;
      const row = find(input);
      if (!row || row.reviewRecord || !['sending', 'sent'].includes(row.phase) ||
          !(['pending', 'uncertain', 'accepted'].includes(row.state) || unresolvedRejection(tenant, row)) ||
          !digest(input.approvalDigest) || !input.command || !input.evidence || !validTime(now) ||
          row.updatedAt !== expectedUpdatedAt || observed?.observedAt < row.updatedAt ||
          row.phase === 'sending' && now <= row.deadlineAt) conflict();
      requireProof(row, 'verified', observed, now);
      if (!saveObservation.run(requestId, step, encoded(observed)).changes) conflict();
      return row;
    }

    function resolve(input) {
      const {requestId, step, now, observed, review} = input;
      return atomic(() => {
        const row = observe(input);
        const {reviewId, reviewer, reasonHash, officialRecord, disposition, checkedAt} = review ?? {};
        if (observed.source !== 'center' || !validTime(checkedAt) || checkedAt < row.updatedAt ||
            checkedAt < row.deadlineAt || now - checkedAt >= 60_000 || observed.observedAt < checkedAt ||
            now - observed.observedAt > 30_000 || !digest(reviewer) || !digest(reasonHash) ||
            typeof reviewId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(reviewId) ||
            !officialId(officialRecord) || officialRecord === requestId ||
            !['executed','notExecuted'].includes(disposition) ||
            observed.value.projectId !== input.command.projectId) conflict();
        const record = {reviewId, reviewer, reasonHash, officialRecord, disposition, checkedAt,
          observedAt: observed.observedAt};
        if (!saveReview.run(requestId, step, encoded(record)).changes) conflict();
        if (row.phase === 'sending') sent.run(null, requestId, step);
        update.run('rejected', now, requestId, step);
        return receipt(input);
      });
    }

    function settle(input) {
      const {requestId, step, command, now, state, receipt} = input;
      if (!validTime(now) || !command) throw new TypeError('调控时间或命令无效');
      if (!['accepted', 'rejected', 'uncertain', 'verified'].includes(state)) throw new TypeError('回执状态无效');
      const proof = receipt === undefined ? null : encoded(receipt);
      return atomic(() => {
        const row = find(input);
        if (state === 'rejected' && notSent.has(proof)) {
          if (row?.phase === 'cancelled' && row.submission === proof) return {state: 'cancelled'};
          if (row?.phase !== 'sending' || row.state !== 'pending' || row.holder !== holder || row.transportAt !== null ||
              !digest(input.approvalDigest) || !input.evidence || now < row.updatedAt) conflict();
          unsent.run(proof, requestId, step);
          update.run('rejected', now, requestId, step);
          return {state: 'cancelled'};
        }
        if (!row || row.phase === 'cancelled' || row.phase === 'reserved' || row.reviewRecord) conflict();
        if (row.state === state) return {state};
        if (row.updatedAt > now || row.state !== 'pending' &&
            !(state === 'verified' && (['accepted', 'uncertain'].includes(row.state) || unresolvedRejection(tenant, row)))) conflict();
        requireProof(row, state, receipt, now);
        if (state === 'verified') {
          if (proof) verify.run(requestId, step, proof);
          if (row.command && proof && !saveObservation.run(requestId, step, proof).changes) conflict();
        } else if (row.phase === 'sending') {
          sent.run(proof, requestId, step);
        }
        update.run(state, now, requestId, step);
        return {state};
      });
    }

    expireDue();
    return {reserve, markSending, track, settle, lookup, cancel, receipt, verification, resolve,
      observe: input => atomic(() => { observe(input); }), details: input => describe(current(input), tenant),
      listPending, hasPendingRead, close() { if (db.isOpen) db.close(); }};
  } catch (error) {
    db.close();
    throw error;
  }
}
