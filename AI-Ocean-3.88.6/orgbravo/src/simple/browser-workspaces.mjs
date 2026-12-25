import {createHash} from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {companies} from '../dashboard/company-accounts.mjs';
import {isId} from '../dashboard/managed-action-policy.mjs';
import {retirementReceipt} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {openAccountSpace} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const roles = ['inventory', 'legacy', 'zhiqing'];
const worker = new URL('../../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs', import.meta.url).href;

export function browserWorkspaceReceiptPath({company, accountId, role}) {
  if (!companies.includes(company) || !isId(accountId) || !roles.includes(role)) throw new TypeError('需要本户已核实的浏览器采集范围');
  const key = createHash('sha256').update(JSON.stringify([company, accountId])).digest('hex');
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'oceanengine-ad-monitor-public', 'ego-spaces',
    key + '.simple-session-' + role + '.json');
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; return null; }
}

async function invokeRetirement(accountId, receipts, signal) {
  const {runBrowserModule} = await import('../dashboard/platform.mjs');
  return runBrowserModule(worker, 'retireCreatedWorkspaces', [accountId, receipts], signal,
    {label: '回收本场只读工作区', timeout: 12_000, maxBuffer: 64 * 1024});
}

async function clearStandardBinding(lease, proof) {
  const record = lease.record;
  if (!record || record.retained) return;
  const sameSpace = record.spaceId === proof.spaceId && record.spaceName === proof.spaceName;
  const pendingName = record.creating && record.spaceId === null ? await readJson(lease.creationPath) : null;
  if (sameSpace || pendingName === proof.spaceName) {
    const {spaceName, preferredName} = record;
    await lease.save({spaceName, preferredName, spaceId: null, retained: false});
    await rm(lease.creationPath, {force: true});
  }
}

export async function releaseBrowserWorkspaces({company, accountId, signal}, {
  invoke = invokeRetirement, openSpace = openAccountSpace, pathFor = browserWorkspaceReceiptPath
} = {}) {
  signal?.throwIfAborted();
  const files = new Map(roles.map(role => [role, pathFor({company, accountId, role})]));
  // The account lease also covers the collectors and platform controls.
  const lease = await openSpace(accountId);
  try {
    signal?.throwIfAborted();
    const receipts = [];
    for (const [role, path] of files) {
      const proof = retirementReceipt(await readJson(path));
      if (!proof) continue;
      if (role === 'zhiqing' && lease.record?.retained && lease.record.spaceId === proof.spaceId) {
        await rm(path, {force: true});
      } else receipts.push({role, proof});
    }
    if (!receipts.length) return;
    const result = await invoke(accountId, receipts, signal);
    signal?.throwIfAborted();
    if (!Array.isArray(result) || result.length !== receipts.length) throw new Error('浏览器工作区回收回执不完整');
    const outcomes = new Map(result.map(({role, status}) => [role, status]));
    if (receipts.some(({role}) => !['gone', 'finished', 'protected'].includes(outcomes.get(role)))) {
      throw new Error('浏览器工作区回收回执与采集范围不一致');
    }
    for (const {role, proof} of receipts) {
      if (outcomes.get(role) !== 'protected' && role === 'zhiqing') await clearStandardBinding(lease, proof);
      await rm(files.get(role), {force: true});
    }
  } finally { await lease.release(); }
}
