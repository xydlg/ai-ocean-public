import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {controlReceipt, controlRequest} from '../orgalpha/src/orgalpha/writer.mjs';
import {archivedReceipt} from '../orgbravo/tests/helpers/control-history.mjs';

export function localSubmission(tenant, command, recordId) {
  const objectId = command.layer === 'project' ? command.projectId : command.id;
  const requestId = 'local-sqlite-' + recordId;
  if (tenant === 'orgbravo') return {officialRequestId: requestId, objectId, ok: true, code: 0};
  const {evidenceHash, ...fields} = command;
  const job = controlRequest({...fields, signal: new AbortController().signal});
  const data = job.key === 'standardEdit' ? {project_id: objectId} :
    job.key === 'taskEdit' ? {schedule_id: objectId} : {[job.key + '_ids']: [objectId]};
  const bytes = Buffer.from(JSON.stringify({request_id: requestId, code: 0, data}));
  const {ok} = controlReceipt(bytes, job);
  return {requestId, objectId, accepted: ok, code: 0, responseHash: hash('sha256', bytes)};
}

export async function historicalGateway(tenant) {
  const load = module => import('../' + tenant + '/src/' + tenant + '/' + module + '.mjs');
  const {approvedReceipt} = await load('operations-receipts');
  const {writeInput} = await load('operations-evidence');
  return function read(row, observed) {
    const plan = JSON.parse(row.plan);
    const {requestId, step, sentAt} = row;
    const {signal, ...raw} = writeInput(plan, plan.layers[step - 1], undefined);
    const record = approvedReceipt(row, null);
    const {evidence, deadlineAt, approvalDigest, policyVersion} = record;
    const command = bindEvidence(raw, evidence);
    const folder = mkdtempSync(join(tmpdir(), 'local-control-history-'));
    const file = join(folder, 'ledger.db');
    const ledger = openTenantLedger(tenant, file);
    const archive = new DatabaseSync(file);
    try {
      // 复验固定日期的历史发送凭证，不给现行网关签发过期的发送许可。
      assert.ok(ledger.reserve({requestId, step, command, now: sentAt}).fresh);
      archive.prepare(`INSERT INTO control_receipt_detail
        (requestId,step,phase,command,evidence,deadlineAt,policyVersion,approvalDigest,sentAt)
        VALUES(?,?,'sending',?,?,?,?,?,?)`).run(requestId, step, JSON.stringify(command), JSON.stringify(evidence),
        deadlineAt, policyVersion, approvalDigest, sentAt);
      ledger.settle({...record, command, now: sentAt, state: 'accepted', receipt: localSubmission(tenant, command, requestId)});
      ledger.settle({...record, command, now: observed.observedAt, state: 'verified', receipt: {...observed, source: 'center'}});
      const receipt = ledger.receipt(record);
      if (tenant === 'orgbravo') assert.deepEqual(receipt, archivedReceipt(row, observed));
      return receipt;
    } finally {
      archive.close();
      ledger.close();
      rmSync(folder, {recursive: true});
    }
  };
}
