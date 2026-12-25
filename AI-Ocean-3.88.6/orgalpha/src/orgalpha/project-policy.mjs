import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {checkedAccountLimits, checkedManagedLimits, checkedManualAccountLimits, checkedManualLimits} from './managed-limits.mjs';
import {isAmountFen} from './operations-evidence.mjs';
import {hasFields, isCollectionAccountList, isFingerprint, isPrivatePath, parseServerJson, validateConfig} from './server-config.mjs';

export const tenant = 'orgalpha';
export const projectFilename = 'project-policy.json';
export const policyFields = ['tenant', 'collectionPaused', 'collectionAccountIds', 'controlAccountIds', 'actions',
  'maxBudgetFen', 'maxBidFen'];
const actionNames = new Set(['enable', 'disable', 'budgetFen', 'bidFen', 'rate']);
const maxBytes = 512 * 1024;
const changed = () => new Error('企业甲项目策略已变更或不可读，暂停采集与调控，请核对发布版本');
const invalid = () => new Error('企业甲项目调控范围、动作或金额无效');
export const digest = text => createHash('sha256').update(text).digest('hex');
export const sameIds = (a,b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
  new Set(a).size === a.length && new Set(b).size === b.length && new Set(a).isSubsetOf(new Set(b));

function independentControls(input) {
  const {actions, controlAccountIds, maxBudgetFen, stopLossAccountIds, coldTrial} = input;
  if (!Object.hasOwn(input, 'stopLossAccountIds') && !Object.hasOwn(input, 'coldTrial')) return {};
  if (!isCollectionAccountList(stopLossAccountIds) || stopLossAccountIds.length && !actions.includes('disable') ||
      !new Set(stopLossAccountIds).isSubsetOf(new Set(controlAccountIds))) {
    throw new Error('独立暂停须明确授权暂停动作和调控范围内的广告户。');
  }
  const result = {stopLossAccountIds: Object.freeze([...stopLossAccountIds])};
  if (!Object.hasOwn(input, 'coldTrial')) return result;
  if (!hasFields(coldTrial, ['accountIds', 'maxBudgetFen', 'maxDurationMinutes'], []) ||
      !actions.includes('enable') || !isCollectionAccountList(coldTrial.accountIds) || !coldTrial.accountIds.length ||
      !new Set(coldTrial.accountIds).isSubsetOf(new Set(stopLossAccountIds)) ||
      !isAmountFen(coldTrial.maxBudgetFen) || maxBudgetFen > 0 && coldTrial.maxBudgetFen > maxBudgetFen ||
      !Number.isInteger(coldTrial.maxDurationMinutes) || coldTrial.maxDurationMinutes < 2 ||
      coldTrial.maxDurationMinutes > 120) {
    throw new Error('冷启动试投须限定已获独立暂停和开启权限的广告户、最高预算和 2 至 120 分钟的期限。');
  }
  result.coldTrial = Object.freeze({accountIds: Object.freeze([...coldTrial.accountIds]),
    maxBudgetFen: coldTrial.maxBudgetFen, maxDurationMinutes: coldTrial.maxDurationMinutes});
  return result;
}

export function policyBody(input) {
  if (!hasFields(input, policyFields, ['policyVersion', 'managedLimits', 'accountLimits', 'manualLimits',
      'manualAccountLimits', 'fundAccountMode', 'stopLossAccountIds', 'coldTrial']) || input.tenant !== tenant ||
      typeof input.collectionPaused !== 'boolean' || !isCollectionAccountList(input.collectionAccountIds) ||
      !input.collectionAccountIds.length || !isCollectionAccountList(input.controlAccountIds)) throw invalid();
  const {collectionPaused, collectionAccountIds, controlAccountIds, actions, maxBudgetFen, maxBidFen} = input;
  const selected = new Set(collectionAccountIds);
  if (collectionAccountIds.some(id => BigInt(id) > 9223372036854775807n) || controlAccountIds.some(id => !selected.has(id)) ||
      !Array.isArray(actions) || actions.some(action => !actionNames.has(action)) ||
      new Set(actions).size !== actions.length || !!controlAccountIds.length !== !!actions.length ||
      (actions.includes('budgetFen') ? !isAmountFen(maxBudgetFen) : maxBudgetFen !== 0) ||
      (actions.includes('bidFen') ? !isAmountFen(maxBidFen) : maxBidFen !== 0)) throw invalid();
  const managedLimits = checkedManagedLimits(input, isAmountFen);
  const accountLimits = checkedAccountLimits(input, isAmountFen);
  const manualLimits = checkedManualLimits(input, isAmountFen);
  const manualAccountLimits = checkedManualAccountLimits(input, isAmountFen);
  const listed = Object.hasOwn(input, 'fundAccountMode');
  if (listed && (input.fundAccountMode !== 'listed' || !manualLimits)) throw invalid();
  return {tenant, collectionPaused, collectionAccountIds: Object.freeze([...collectionAccountIds]),
    controlAccountIds: Object.freeze([...controlAccountIds]), actions: Object.freeze([...actions]), maxBudgetFen, maxBidFen,
    ...(managedLimits && {managedLimits}), ...(accountLimits && {accountLimits}),
    ...(manualLimits && {manualLimits}), ...(manualAccountLimits && {manualAccountLimits}),
    ...(listed && {fundAccountMode: input.fundAccountMode}), ...independentControls(input)};
}

export function validateProject(input, config, publishedAt) {
  const policy = policyBody(input);
  const parsed = validateConfig(config);
  if (parsed.spiTasks.length || parsed.creationGrants.length || !sameIds(parsed.stopLossAccountIds, policy.stopLossAccountIds ?? []) ||
      !sameIds(parsed.collectionAccountIds, policy.collectionAccountIds)) {
    throw new Error('项目名单与中心配置不一致，或含有未启用的能力');
  }
  const selected = new Set(policy.collectionAccountIds), control = new Set(policy.controlAccountIds);
  const admins = new Set(parsed.adminDeviceIds);
  const manual = new Set(parsed.adminManagedGrants.flatMap(grant => grant.manualAccountIds ?? []));
  for (const device of parsed.devices) {
    if (device.expiresAt <= publishedAt || device.accountIds.some(id => !selected.has(id)) ||
        device.controlAccountIds?.some(id => !control.has(id))) throw new Error('设备过期或超出项目授权');
    if (!admins.has(device.id)) for (const id of device.controlAccountIds ?? []) manual.add(id);
  }
  if (parsed.stopLossAccountIds.some(id => !manual.has(id))) throw new Error('独立暂停须明确授权设备手动调控。');
  for (const grant of config.adminManagedGrants ?? []) {
    if (grant.accountIds.some(id => !control.has(id)) || grant.restoredAt > publishedAt) {
      throw new Error('管理员托管范围或恢复时间无效');
    }
  }
  if (parsed.orderTokenFile || parsed.orderAnchorIds || parsed.orderNames) throw new Error('企业甲项目禁止接入企业乙订单');
  return parsed;
}

export function releaseVersion(policy, config, publication) {
  return digest(JSON.stringify(policyBody(policy)) + '\n' + digest(JSON.stringify({publication, config})));
}

export function verifyPublication(policy, config, publication) {
  if (!isFingerprint(policy.policyVersion) ||
      !hasFields(publication, ['actor','publishedAt','previousPolicyVersion','previewDigest'], []) ||
      typeof publication.actor !== 'string' || !/^[\p{L}\p{N}._@-]{1,96}$/u.test(publication.actor) ||
      !Number.isSafeInteger(publication.publishedAt) || publication.publishedAt <= 0 ||
      publication.publishedAt > Date.now() || !isFingerprint(publication.previewDigest) ||
      publication.previousPolicyVersion !== null && !isFingerprint(publication.previousPolicyVersion) ||
      releaseVersion(policy, config, publication) !== policy.policyVersion) throw changed();
  return validateProject(policy, config, publication.publishedAt);
}

export function versionDirectory(path, version) {
  if (!isPrivatePath(path) || basename(path) !== projectFilename || !isFingerprint(version)) throw changed();
  return join(dirname(path), 'project-releases', version);
}

const unchanged = (before, after) => before.ino === after.ino && before.dev === after.dev &&
  before.ctimeNs === after.ctimeNs && before.size === after.size && after.nlink === 1n;

export function readProtected(path, owner, modes, watched) {
  if (!isPrivatePath(path) || realpathSync(path) !== path) throw changed();
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || ![0, process.getuid()].includes(directory.uid) || directory.mode & 0o022) throw changed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, {bigint:true});
    if (!stat.isFile() || !owner.includes(Number(stat.uid)) || stat.nlink !== 1n ||
        !modes.includes(Number(stat.mode & 0o7777n)) || stat.size <= 0n || stat.size > BigInt(maxBytes)) throw changed();
    const buf = Buffer.alloc(Number(stat.size) + 1);
    try {
      const length = readSync(fd, buf);
      if (length !== Number(stat.size) || !unchanged(stat, fstatSync(fd,{bigint:true}))) throw changed();
      watched.set(path,stat);
      try { return parseServerJson(buf.subarray(0,length)); }
      catch { throw new Error('项目文件须为不含重复字段的有效 JSON'); }
    } finally { buf.fill(0); }
  } finally { closeSync(fd); }
}

export function checkProtected(watched) {
  for (const [file,stat] of watched) {
    if (!unchanged(stat,lstatSync(file,{bigint:true}))) throw changed();
  }
}

export function loadProject(path) {
  const owner = path.startsWith('/etc/') ? [0] : [0,process.getuid()];
  const watched = new Map();
  const input = readProtected(path, owner, [0o440,0o400], watched);
  const dir = versionDirectory(path, input.policyVersion);
  const publication = readProtected(join(dir,'publication.json'), owner, [0o440,0o400], watched);
  const configPath = join(dir,'config.json');
  const owners = process.getuid() === 0 ? [lstatSync(configPath).uid] : [0,process.getuid()];
  const config = readProtected(configPath, owners, [0o400], watched);
  const parsed = verifyPublication(input,config,publication);
  let invalidated = false;
  function current() {
    if (invalidated) return false;
    try { checkProtected(watched); }
    catch { invalidated = true; }
    return !invalidated;
  }
  if (!current()) throw changed();
  const projectPolicy = Object.freeze({...policyBody(input), policyVersion: input.policyVersion,
    publication: Object.freeze(publication), current});
  return {projectPolicy, config, parsed};
}

export function lastRestore(db) {
  const restored = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_maintenance_restore'").get();
  return restored ? db.prepare('SELECT max(at) AS at FROM td_maintenance_restore').get().at : null;
}

export function checkRestoreAt(at, config) {
  if (!(at === null || Number.isSafeInteger(at) && at > 0) ||
      (config.adminManagedGrants ?? []).some(grant => (grant.restoredAt ?? null) !== at)) {
    throw new Error('恢复记录与管理员授权不匹配，请重新核对授权');
  }
}

export function checkRestore(db, config) {
  checkRestoreAt(lastRestore(db),config);
}

export function assertSameAccounts(before, after) {
  const a = policyBody(before), b = policyBody(after);
  for (const key of ['collectionAccountIds','controlAccountIds','actions']) {
    if (!sameIds(a[key],b[key])) throw new Error('项目策略与当前生效范围不一致');
    delete a[key];
    delete b[key];
  }
  if (!isDeepStrictEqual(a,b)) throw invalid();
}
