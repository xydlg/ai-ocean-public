import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {controlTimes} from './directory-coverage.mjs';
import {controlCapacityMessage, targetControlFits} from './control-capacity.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';
import {handle} from './ocean-data.mjs';

export const marketingSiblings = Symbol('marketingSiblings');

export class ControlError extends Error {
  status = 400;
}

export class ControlCapacityError extends ControlError {
  status = 422;
  publicMessage = controlCapacityMessage;
  constructor() {
    super(controlCapacityMessage);
  }
}

export function requireAccess(deviceId, allowedIds, accountId) {
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(deviceId) ||
      !isAccountList(allowedIds) || !allowedIds.includes(accountId)) {
    throw Object.assign(new ControlError('当前设备没有该企业甲广告户的授权。'), {status: 403});
  }
}

export function targetOf({roomId, accountId, edition, id, enabled}) {
  if (![roomId, accountId, id].every(isAccountId) || !['standard', 'marketing', 'task'].includes(edition) ||
      typeof enabled !== 'boolean') throw new ControlError('请核对完整房间号、户号、对象 ID、版本和启停方向。');
  return {roomId, accountId, edition, id, enabled};
}

function unique(rows, field, id, message) {
  const matches = Array.isArray(rows) ? rows.filter(row => row?.[field] === id) : [];
  if (matches.length !== 1) throw new ControlError(message);
  return matches[0];
}

function belongs(row, accountId) {
  return (row?.company === undefined || row.company === 'orgalpha') &&
    (row?.accountId === undefined || row.accountId === accountId);
}

function children(rows, projectId, excludeId, accountId) {
  if (!Array.isArray(rows) || rows.some(row => !isAccountId(row?.projectId) || !isAccountId(row.id) || !belongs(row, accountId))) {
    throw new ControlError('父项目与子对象的归属不完整。');
  }
  const group = rows.filter(row => row.projectId === projectId);
  if (new Set(group.map(row => row.id)).size !== group.length || group.some(row => typeof row.enabled !== 'boolean')) {
    throw new ControlError('同一父项目下有重复对象或开关未知的兄弟对象。');
  }
  return group.filter(row => row.id !== excludeId).map(({id, enabled}) => [id, enabled]).sort(([a], [b]) => a.localeCompare(b));
}

export function switches(detail, {accountId, edition, id, awemeId, enabled: desired}) {
  if (detail?.partial !== false) throw new ControlError('本户广告明细不完整，请先刷新。');
  const row = unique(detail[edition === 'task' ? 'tasks' : edition], 'id', id, '本户未找到唯一的调控对象。');
  const {projectId, enabled} = row;
  if (!isAccountId(projectId) || typeof enabled !== 'boolean') throw new ControlError('父项目 ID 或目标开关未知。');
  const parent = edition === 'task'
    ? unique(detail.standard, 'id', projectId, '定向溢价任务缺少唯一的智擎父项目。') : row;
  if (![detail, row, parent].every(item => belongs(item, accountId))) throw new ControlError('广告对象的企业或户号不一致。');
  if (parent.awemeId !== awemeId || (row.awemeId != null && row.awemeId !== awemeId)) {
    throw new ControlError('广告对象与当前直播间的抖音号不一致。');
  }
  if (edition === 'marketing') {
    const units = detail.marketing.concat(detail[marketingSiblings] ?? []);
    const related = children(units, projectId, id, accountId);
    if (id === projectId || typeof row.parentEnabled !== 'boolean' || units.some(item =>
      item.projectId === projectId && (item.parentEnabled !== row.parentEnabled || item.id === projectId))) {
      throw new ControlError('标准版父项目和单元的归属或父项目开关待核实。');
    }
    if (desired === true && !row.parentEnabled && row.parentDeliveryType === 'DURATION') {
      throw new ControlError('当前投放类型不支持开启标准版父项目，未提交单元开关。');
    }
    return {projectId, enabled, parentEnabled: row.parentEnabled, related};
  }
  if (parent.id !== parent.projectId || typeof parent.enabled !== 'boolean') {
    throw new ControlError('智擎父项目的归属或开关待核实。');
  }
  const related = children(detail.tasks, projectId, edition === 'task' ? id : null, accountId);
  return {projectId, enabled, parentEnabled: edition === 'task' ? parent.enabled : null, related};
}

function layersFor({edition, enabled}, before) {
  if (edition === 'marketing') {
    const layers = before.enabled === enabled ? [] : ['promotion'];
    if (!enabled || before.parentEnabled) return layers;
    if (before.related.some(([, on]) => on)) throw new ControlError('开启标准版父项目会同时启用其他兄弟单元。');
    return [...layers, 'project'];
  }
  if (edition === 'task' && enabled && !before.parentEnabled) {
    throw new ControlError('智擎父项目已关闭，任务授权不包含开启父项目。');
  }
  if (before.enabled === enabled) return [];
  if (edition === 'standard' && enabled && before.related.some(([, on]) => on)) {
    throw new ControlError('开启智擎父项目会同时启用已有的定向溢价任务。');
  }
  return [edition === 'task' ? 'task' : 'project'];
}

export function planFor(view, target, at) {
  const {accountId, roomId} = target;
  if (view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo) throw new ControlError('企业甲中心快照来源或版本无效。');
  const account = unique(view.accounts, 'accountId', accountId, '企业甲快照中没有唯一匹配的广告户。');
  const room = unique(view.rooms, 'roomId', roomId, '企业甲快照中没有唯一匹配的直播间。');
  if (!belongs(account, accountId) || !belongs(room, accountId) ||
      !isAccountList(room.accountIds) || !room.accountIds.includes(accountId)) {
    throw new ControlError('广告户未绑定当前直播间。');
  }
  const {anchorId, startedAt, awemeId} = room;
  if (room.status !== 'LIVING' || room.endedAt !== null || !isAccountId(anchorId) ||
      !Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > room.observedAt) {
    throw new ControlError('当前直播间未在播或缺少有效的主播和开播记录。');
  }
  if (!handle(awemeId)) throw new ControlError('直播间抖音号未知。');
  const link = unique(account.awemes, 'awemeId', awemeId, '该户未唯一授权当前直播间的抖音号。');
  if (!belongs(link, accountId) || link.valid === false || room.demo || room.conflict || room.overlap ||
      room.adConflict || room.mixed || room.incomplete) throw new ControlError('该户与当前直播间的归属或授权待核实。');
  if (view.rooms.some(other => other !== room && other?.status === 'LIVING' && other.awemeId === awemeId &&
      other.accountIds?.includes(accountId))) throw new ControlError('同户抖音号对应多个在播场次，请先核对直播间。');
  if (account.detailPartial || account.detailOmitted) throw new ControlError('本户广告明细不完整，请先刷新。');
  const times = controlTimes(room, account, view.asOf, at, beijingDay);
  if (account.stale !== false || !times) {
    throw new ControlError('本户直播间或广告开关证据已过期或缺失，请先刷新。');
  }
  const before = switches(account.detail, {...target, awemeId});
  const layers = Object.hasOwn(target, 'enabled') ? layersFor(target, before) : [];
  if ((layers.length || !Object.hasOwn(target, 'enabled')) && !targetControlFits(account, target.edition, before)) {
    throw new ControlCapacityError();
  }
  const identity = {company: 'orgalpha', ...target, projectId: before.projectId, anchorId, awemeId, startedAt};
  return {identity, before, layers, evidenceUntil: times.expiresAt};
}
