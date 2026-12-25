import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {isPrivateFile, privateDirectory} from '../runtime/private-db.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {retirementReceipt} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {isBrowserProfile} from './client-config.mjs';
import {hasFields, isAccountId, parseServerJson} from './client-validation.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exists = path => lstatSync(path, {throwIfNoEntry: false});
const pid = value => Number.isInteger(value) && value > 1 && value <= 0x7fffffff;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const inspectionPrefix = '企业甲只读核对 · ';
export const isInspectionSpace = name => typeof name === 'string' && name.startsWith(inspectionPrefix) &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(name.slice(inspectionPrefix.length));
const fields = ['binding', 'spaceName', 'day', 'inspection', 'task', 'scope', 'pid', 'executor', 'proof', 'address', 'closing'];
const inspectionScope = ({profileId, accountId, day, edition, projectId, id}) =>
  hash([profileId, accountId, day, edition, projectId, id]);
const check = valid => { if (!valid) throw new Error('工作区记录待核。'); };

function directoryId(directory) {
  check(privateDirectory(directory) && resolve(directory) === realpathSync(directory));
  const {dev, ino} = lstatSync(directory, {bigint: true});
  return [directory, String(dev), String(ino)];
}

export function readPrivateRecord(path) {
  directoryId(dirname(path));
  const file = lstatSync(path);
  check(isPrivateFile(path, file) && file.size > 0 && file.size <= 8192);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    check(isPrivateFile(path, current) && current.dev === file.dev && current.ino === file.ino);
    const bytes = Buffer.alloc(file.size + 1);
    check(readSync(fd, bytes) === file.size && fstatSync(fd).ctimeMs === file.ctimeMs);
    return parseServerJson(bytes.subarray(0, file.size));
  } finally { closeSync(fd); }
}

function load(path) {
  const {record, checksum, ...extra} = readPrivateRecord(path + '.json');
  check(!Object.keys(extra).length && checksum === hash(record) && hasFields(record, fields, []));
  const {binding, spaceName, day, inspection, task, scope} = record;
  check(hex(binding) && isInspectionSpace(spaceName) && inspection === true && hex(scope) &&
    typeof day === 'string' && beijingDay(beijingMidnight(day)) === day && pid(record.pid) && typeof record.closing === 'boolean');
  check(task === null || hasFields(task, ['projectId', 'id'], []) &&
    isAccountId(task.id) && isAccountId(task.projectId) && task.id !== task.projectId);
  return record;
}

function save(path, record, prior) {
  const file = path + '.json';
  const target = prior ? file + '.next' : file;
  if (prior) check(isDeepStrictEqual(load(path), prior));
  writeFileSync(target, JSON.stringify({record, checksum: hash(record)}), {flag: 'wx', mode: 0o600, flush: true});
  if (prior) renameSync(target, file);
}

function exited(id) {
  try { process.kill(id, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export function checkPendingInspection(input, binding) {
  const {path, spaceName, accountId, day, edition, projectId, id} = input;
  check(path === join(dirname(path), hash(accountId) + '.proof') && !exists(path) && !exists(path + '.stop'));
  const record = load(path);
  check(record.binding === binding && record.scope === inspectionScope(input) &&
    record.spaceName === spaceName && record.day === day && !record.closing &&
    record.executor === null && record.proof === null && record.address === null &&
    isDeepStrictEqual(record.task, edition === 'task' ? {projectId, id} : null));
}

export function cancelPendingInspection(input, binding) {
  checkPendingInspection(input, binding);
  unlinkSync(input.path + '.json');
}

export function trackWorkspace(path, proof, binding) {
  let record = load(path);
  check(isDeepStrictEqual(retirementReceipt(proof), proof) && isDeepStrictEqual(readPrivateRecord(path), proof) &&
    record.binding === binding && record.spaceName === proof.spaceName && record.executor === null &&
    record.proof === null && record.address === null && !record.closing);
  return address => {
    const digest = hash(address);
    if (record.address === digest) return;
    const next = {...record, executor: process.pid, proof: hash(proof), address: digest};
    save(path, next, record);
    record = next;
  };
}

export function checkRetirement(path, proof, {record, parentPid, deadline}, address) {
  check(pid(parentPid) && Number.isSafeInteger(deadline) && Date.now() < deadline &&
    record.closing && record.address === hash(address) && record.proof === hash(proof) &&
    isDeepStrictEqual(load(path), record) && isDeepStrictEqual(readPrivateRecord(path), proof));
  process.kill(record.pid, 0);
  process.kill(parentPid, 0);
}

export function desktopRecovery({dataDirectory, slots, profileId, accountId, create}) {
  check(isAccountId(accountId) && isBrowserProfile(profileId));
  const root = dataDirectory ?? slots;
  if (!create && !exists(root)) return null;
  const installation = directoryId(root);
  const directory = join(root, 'desktop-recovery');
  if (!privateDirectory(directory, {create})) return null;
  const identity = directoryId(directory);
  const path = join(directory, hash(accountId) + '.proof');
  const binding = hash(['orgalpha', installation, identity, import.meta.dirname, directoryId(slots), profileId, accountId]);
  function current() {
    check(isDeepStrictEqual(directoryId(directory), identity) && !exists(path + '.json.next'));
    if (!exists(path + '.json')) {
      check(!exists(path) && !exists(path + '.stop'));
      return null;
    }
    const record = load(path);
    check(record.binding === binding && pid(record.executor) && hex(record.address));
    const stop = exists(path + '.stop');
    if (stop) check(record.inspection && isPrivateFile(path + '.stop', stop) && stop.size === 0);
    const proof = readPrivateRecord(path);
    check(isDeepStrictEqual(retirementReceipt(proof), proof) && proof.profileId === profileId &&
      proof.spaceName === record.spaceName && record.proof === hash(proof));
    const running = !exited(record.pid) || !exited(record.executor) ||
      process.platform !== 'win32' && !exited(-record.pid);
    return {record, proof, running};
  }

  function start(childPid, workspace, scope) {
    check(pid(childPid) && !current() && workspace.profileId === profileId && workspace.accountId === accountId &&
      workspace.path === path && isInspectionSpace(workspace.spaceName) && scope.accountId === accountId &&
      scope.day === beijingDay(Date.now()) && ['standard', 'task'].includes(scope.edition) &&
      isAccountId(scope.projectId) && isAccountId(scope.id) && (scope.edition === 'standard') === (scope.projectId === scope.id));
    const task = scope.edition === 'task' ? {projectId: scope.projectId, id: scope.id} : null;
    save(path, {binding, spaceName: workspace.spaceName, day: scope.day, inspection: true, task,
      scope: inspectionScope({...scope, profileId}), pid: childPid, executor: null, proof: null, address: null, closing: false}, null);
  }

  function closing(childPid, previous) {
    check(pid(childPid) && !previous.record.closing && !previous.running && isDeepStrictEqual(current(), previous));
    const record = {...previous.record, pid: childPid, closing: true};
    save(path, record, previous.record);
    return record;
  }

  function clear(previous) {
    const latest = current();
    check(latest && !latest.running && isDeepStrictEqual(latest.proof, previous.proof) &&
      isDeepStrictEqual(latest.record, {...previous.record, pid: latest.record.pid, closing: true}));
    if (exists(path + '.stop')) unlinkSync(path + '.stop');
    unlinkSync(path);
    unlinkSync(path + '.json');
  }

  return {path, binding, current, start, closing, clear};
}
