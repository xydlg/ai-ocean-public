import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {createOrderBinding, hasAwemes, missingLinks, orderName, selectedIdentities, unrelatedDirectory} from './center-rooms.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {recent} from './center-reports.mjs';
import {hasFields, isAccountList, isCollectionAccountList} from './server-config.mjs';
import {completeName, createRosterStore, reject} from './roster-store.mjs';
import {createSettlement} from './settlement.mjs';

const allAllowed = (ids, allowed) => ids.length > 0 && ids.every(id => allowed.has(id));
const idsOf = group => group.entries.map(({account}) => account.accountId).sort();
const verified = ({data, selectedAwemes}, at) => hasAwemes(data, at) && (!selectedAwemes || !data.awemes.limited);

function handles(accounts, at, allowed, business) {
  const result = new Map();
  for (const account of accounts) {
    const {accountId, data} = account;
    if (!allowed.has(accountId) || !verified(account, at)) continue;
    for (const {awemeId, name} of business ? selectedIdentities(account) : data.awemes.rows) {
      const row = result.get(awemeId) ?? {awemeId, name, accountIds: []};
      if (name !== row.name) row.name = null;
      row.accountIds.push(accountId);
      result.set(awemeId, row);
    }
  }
  return result;
}

function diagnostic(group, at) {
  const {room, saved} = group;
  if (group.conflict || group.mixed) return ['room_conflict', '关联户的房间身份、开下播时间或状态不一致'];
  if (group.overlap) return ['name_conflict', '同一订单主播的多个场次时间重叠，已停止核算'];
  if (group.unknownIds?.length) return ['directory_unknown', '关联户的抖音号授权目录待核实'];
  if (group.unlinked) return ['account_unlinked', '名册关联户已撤出目录或不再授权对应的抖音号'];
  if (group.outOfScope) return ['account_conflict', '本场出现名册以外的关联户'];
  if (group.incomplete) return ['rooms_incomplete', '关联抖音号的场次回执缺失或超时'];
  if (!room.startedAt || room.status === 'END' && !room.endedAt) return ['time_missing', '场次缺少开播或下播时间'];
  if (!group.query) return ['profile_incomplete', '请补全主播身份和本场关联户'];
  if (saved?.failures) return ['orders_failed', '订单查询失败，等待复查原场次窗口'];
  if (saved?.partial) return ['orders_incomplete', '订单身份或支付记录不完整'];
  if (!recent(saved?.asOf, at, 10 * 60_000)) return ['orders_missing', '本场尚无有效订单回执'];
  if (group.entries.some(({room}) => room.reportedSpendFen == null || room.reportRegressed ||
      room.reportPeakFen != null)) return ['spend_missing', '分户消耗缺失或回退，等待核实'];
  return null;
}

function diagnostics({accounts, groups, allowed, at, settlements}) {
  const result = [];
  const affected = new Map();
  for (const group of groups) {
    const accountIds = idsOf(group);
    if (!allAllowed(accountIds, allowed) || group.room.status === 'PREPARING' ||
        group.entries[0].account.selectedAwemes !== undefined && group.room.status !== 'LIVING') continue;
    const info = diagnostic(group, at);
    if (!info) continue;
    const [code, message] = info;
    result.push({code, message, accountIds, roomIds: [group.room.roomId]});
    for (const id of group.unknownIds ?? []) {
      if (!affected.has(id)) affected.set(id, []);
      affected.get(id).push(group.room.roomId);
    }
  }
  for (const account of accounts) {
    const {accountId, data, probeCovered} = account;
    const requested = account.requestedAwemes ?? account.selectedAwemes;
    if (!allowed.has(accountId) || requested?.size === 0) continue;
    if (!hasAwemes(data, at) || requested && data.awemes.limited) {
      result.push({code: 'directory_unknown', message: '抖音号授权目录未返回或已过期',
        accountIds: [accountId], roomIds: affected.get(accountId) ?? []});
      continue;
    }
    const identities = selectedIdentities(account);
    if (requested && identities.length < requested.size) {
      result.push({code: 'account_unlinked', message: '已选广告户不再授权对应的抖音号',
        accountIds: [accountId], roomIds: []});
    }
    const awaitingProbe = requested && data.rooms.at == null && recent(account.selectedAt, at, freshMs);
    if (!probeCovered && identities.length && (data.rooms.failures || !awaitingProbe && !recent(data.rooms.at, at, freshMs))) {
      const roomIds = groups.filter(group => allAllowed(idsOf(group), allowed) &&
        identities.some(row => row.awemeId === group.room.awemeId)).map(group => group.room.roomId);
      result.push({code: 'rooms_incomplete', message: '场次目录等待恢复', accountIds: [accountId], roomIds});
    } else if (data.rooms.failedManualAwemeIds?.length) {
      result.push({code: 'rooms_incomplete', message: '手选抖音号的场次查询失败，等待复查',
        accountIds: [accountId], roomIds: []});
    }
  }
  const requested = accounts[0]?.requestedAccountsByAweme;
  for (const row of settlements) {
    if (row.status === 'verified' || requested && !row.accountIds.every(id => requested.get(row.awemeId)?.has(id))) continue;
    result.push({code: 'settlement_pending', message: row.message, accountIds: row.accountIds, roomIds: [row.roomId]});
  }
  return result;
}

const clock = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', timeStyle: 'medium', hourCycle: 'h23'});

function unassignedIssue({count, times}) {
  const when = times.map(at => clock.format(at)).join('、');
  const label = count > times.length ? `最近 ${times.length} 笔的` : '';
  const message = `今日有 ${count} 笔支付缺少主播编号和姓名，未计入任何直播间。请按${label}北京时间 ${when} 在企业甲订单系统核对。`;
  return {code: 'orders_unassigned', message, accountIds: [], roomIds: []};
}

export function createRoster({db, now, orderNames, orderAnchorIds, anchorLabels}) {
  const records = createRosterStore({db, now, orderNames, orderAnchorIds, anchorLabels});
  const original = createOrderBinding({orderNames, orderAnchorIds});
  const strict = orderAnchorIds !== undefined;
  const nicknameOnly = orderNames === undefined && !strict;
  const rechecks = new Map();
  let center, directory, archiveScope;
  let lastScan;
  function observeOrders(reply) {
    if (!Array.isArray(reply?.candidates) || !recent(reply.asOf, now(), dayMs)) return;
    records.observe(reply.candidates, reply.asOf);
    if (!lastScan || reply.asOf >= lastScan.asOf) {
      lastScan = {asOf: reply.asOf, unassigned: reply.unassignedPayments};
    }
  }
  function withNickname(room, at) {
    if (!nicknameOnly || room.name !== undefined || !isAccountList(room.accountIds) ||
        !room.accountIds.length || !center?.available(at)) return room;
    const ids = new Set(room.accountIds), names = new Set();
    for (const account of center.accounts()) {
      const {accountId, data} = account;
      if (!ids.delete(accountId)) continue;
      if (!verified(account, at)) return room;
      const match = data.awemes.rows.filter(item => item.awemeId === room.awemeId);
      if (match.length !== 1 || !orderName(match[0], undefined)) return room;
      names.add(match[0].name);
    }
    return !ids.size && names.size === 1 ? {...room, name: [...names][0]} : room;
  }
  function resolve(room, at) {
    const row = records.lookup(room, at);
    if (row) {
      if (row.source === 'config' && !completeName(row.orderName)) return null;
      return row;
    }
    if (row === null || orderNames !== undefined) return null;
    const name = orderName(withNickname(room, at), undefined);
    return name && {source: 'legacy', orderName: name, awemeIds: [room.awemeId]};
  }
  function label(room) {
    const row = records.lookup(room, now());
    if (row?.source === 'admin') {
      if (room.accountIds?.some(id => !row.accountIds.includes(id))) return null;
      return row.anchorName;
    }
    if (row === null) return null;
    return Object.hasOwn(anchorLabels ?? {}, room.awemeId) ? anchorLabels[room.awemeId] : null;
  }

  function binding(room) {
    const at = now(), assignment = records.lookup(room, at);
    if (assignment === null) return null;
    const prior = records.catalogue().rooms.get(room.roomId);
    let value;
    if (assignment?.source === 'admin') {
      if (room.accountIds?.some(id => !assignment.accountIds.includes(id))) return null;
      value = createHash('sha256').update(JSON.stringify(['td-roster-v1', assignment.id, assignment.version,
        assignment.orderName, assignment.orderAnchorId, assignment.accountIds, assignment.awemeIds])).digest('hex');
    } else value = original(withNickname(room, at));
    if (!prior || prior.until === null || prior.until > at) return value;
    return createHash('sha256').update(JSON.stringify(['td-roster-release-v1', value, prior.id, prior.version, prior.until])).digest('hex');
  }

  function nextChange(at) {
    let next = Infinity;
    for (const {effectiveAt, until} of records.catalogue().rows) {
      if (effectiveAt > at) next = Math.min(next, effectiveAt);
      if (until > at) next = Math.min(next, until);
    }
    return next;
  }

  function orderDirectory(at = now()) {
    const catalogue = records.catalogue();
    if (directory?.version !== catalogue.version || directory.at > at || directory.until <= at) {
      directory = {version: catalogue.version, strict, at, until: nextChange(at), rows: catalogue.rows};
    }
    return directory;
  }

  function partialScope(full, at) {
    if (!center?.available(at)) return null;
    const directory = center.accounts();
    const accounts = full.accounts.length === directory.length ? directory : directory.filter(row => row.requestedAwemes?.size);
    const fresh = new Set(), excluded = new Set(), unknown = new Map();
    for (const account of accounts) {
      const {accountId, requestedAwemes, selectedAwemes} = account;
      if (verified(account, at)) fresh.add(accountId);
      else if ((requestedAwemes ?? selectedAwemes)?.size === 0) excluded.add(accountId);
      else unknown.set(accountId, account);
    }
    if (accounts.length !== full.accounts.length || fresh.size !== full.health.directory.awemes ||
        full.accounts.some(row => !fresh.has(row.accountId) &&
          (row.awemes.length || !excluded.has(row.accountId) && !unknown.has(row.accountId)))) return null;
    function independent(room) {
      const assignment = resolve(room, at);
      if (!assignment || room.accountIds?.some(id => !fresh.has(id))) return false;
      for (const account of unknown.values()) {
        if (account.requestedAwemes?.has(room.awemeId) || !unrelatedDirectory(account, room, assignment, at, resolve)) return false;
      }
      return true;
    }
    if (accounts[0]?.selectedAwemes === undefined) {
      if (!fresh.size ||
          !records.catalogue().rows.some(row => row.awemeIds.some(awemeId => independent({awemeId})))) return null;
    }
    function recheck(room, allowed) {
      const assignment = records.lookup(room, at);
      for (const id of [...room.accountIds, ...(assignment?.accountIds ?? [])]) {
        if (excluded.has(id) && allowed.has(id)) rechecks.set(id, at);
      }
    }
    return {independent, recheck};
  }

  const settlement = createSettlement({db, now, resolve, binding, version: records.version, nicknameOnly});
  let assignmentScope;
  function requiredAccountIds(at = now()) {
    const ids = center?.ordersEnabled === false ? new Set() : settlement.requiredAccountIds(at);
    const directory = orderDirectory(at);
    if (assignmentScope?.directory !== directory) {
      const active = new Set();
      // 指定单场的原户由采集选择、未结算记录或该场的复盘请求覆盖。
      for (const {accountIds, effectiveAt, until, roomId} of directory.rows) {
        if (effectiveAt > at || until !== null && until <= at || roomId) continue;
        for (const id of accountIds) active.add(id);
      }
      assignmentScope = {directory, active};
    }
    for (const id of assignmentScope.active) ids.add(id);
    for (const [id, requestedAt] of rechecks) {
      if (recent(requestedAt, at, freshMs)) ids.add(id);
      else rechecks.delete(id);
    }
    return ids;
  }

  function capture(accounts, groups, at) {
    if (rechecks.size) for (const account of accounts) {
      if (rechecks.has(account.accountId) && verified(account, at)) rechecks.delete(account.accountId);
    }
    settlement.capture(accounts, groups, at);
  }

  const orderBinding = Object.freeze(Object.assign(binding, {resolve, label, nextChange, version: records.version,
    authorized: (room, accounts) => !missingLinks(resolve(room, now()), accounts).length,
    attachArchive: settlement.attachArchive, accept: settlement.accept, repaired: settlement.repaired,
    verified: settlement.verified, canArchive: settlement.canArchive, matchesClosed: settlement.matchesClosed,
    matchesSubset: settlement.matchesSubset,
    partialScope,
  }));

  function visible(context, includeScheduled) {
    const {awemes, allowed, at} = context;
    const result = [];
    for (const row of records.catalogue().rows) {
      if (row.until !== null && row.until <= at || row.effectiveAt > at && !includeScheduled) continue;
      const {id, source, roomId, effectiveAt, until, orderAnchorId, orderName, anchorName, awemeIds} = row;
      const links = awemeIds.map(id => awemes.get(id)?.accountIds ?? []);
      const accountIds = source === 'config' ? [...new Set(links.flat())].sort() : [...row.accountIds];
      if (!allAllowed(accountIds, allowed) || links.some(ids => !ids.some(id => accountIds.includes(id))) ||
          accountIds.some(id => !links.some(ids => ids.includes(id)))) continue;
      result.push({id, source, roomId, effectiveAt, until, orderAnchorId, orderName, anchorName,
        awemeIds: [...awemeIds], accountIds});
    }
    return result;
  }

  function entries(allowedIds) {
    const at = now();
    if (!center?.available(at) || !isCollectionAccountList(allowedIds)) return [];
    const allowed = new Set(allowedIds);
    return visible({at, allowed, awemes: handles(center.accounts(), at, allowed)}, false);
  }

  function management(context) {
    const entries = visible(context, true);
    const ids = new Set(entries.filter(row => row.until === null).map(row => row.id));
    const inactiveEntries = [];
    const {accounts, awemes, at, business} = context;
    const missing = new Set(accounts.filter(account => !verified(account, at)).map(account => account.accountId));
    for (const row of records.catalogue().active.values()) {
      if (business && (row.accountIds.some(id => !business.has(id)) ||
          !row.awemeIds.some(id => accounts[0]?.requestedAccountsByAweme?.has(id)))) continue;
      if (ids.has(row.id) || (row.source === 'config' ? missing.size : row.accountIds.some(id => missing.has(id)))) continue;
      const awemeIds = row.awemeIds.filter(id => awemes.has(id) &&
        awemes.get(id).accountIds.some(accountId => row.accountIds.includes(accountId)));
      const accountIds = row.accountIds.filter(accountId =>
        awemeIds.some(id => awemes.get(id).accountIds.includes(accountId)));
      inactiveEntries.push({id: row.id, version: row.version, awemeIds, accountIds, effectiveAt: row.effectiveAt, until: row.until});
    }
    const inactive = new Set(inactiveEntries.map(row => row.id));
    return {entries: entries.filter(row => !inactive.has(row.id)), inactiveEntries, visible: ids, inactive};
  }

  function configRoom({accounts, awemes, at}, row) {
    const [awemeId] = row.awemeIds;
    const ids = awemes.get(awemeId)?.accountIds;
    if (row.effectiveAt > at || !ids || !isDeepStrictEqual(ids.toSorted(), row.accountIds)) return;
    const matches = center.groups(at).filter(({room}) => room.awemeId === awemeId && room.status === 'LIVING');
    if (matches.length !== 1) return;
    const group = matches[0];
    const {roomId, anchorId, startedAt} = group.room;
    if (group.assignment || group.query?.name !== row.orderName || group.query.to !== null ||
        !anchorId || !startedAt || startedAt >= row.effectiveAt || !isDeepStrictEqual(idsOf(group), row.accountIds) ||
        group.entries.some(({room}) => room.anchorId !== anchorId || room.startedAt !== startedAt)) return;
    if (accounts.some(({data, addedAt}) => !hasAwemes(data, at) || data.awemes.limited ||
        addedAt > row.effectiveAt || !(data.awemes.scopeChangedAt <= startedAt))) return;
    return {roomId, anchorId, startedAt};
  }

  async function sync(deviceId, allowedIds, business, authorize, signal) {
    const generation = records.version();
    const authorized = () => !signal?.aborted && center.available(now()) && authorize?.() === true;
    if (!authorized()) throw reject(403, '管理权限已变化');
    let reply;
    try {
      reply = await center.syncCandidates(signal);
    } catch (error) {
      if (error?.status === 429) throw reject(429, '等待订单查询配额，请稍后重试');
      throw reject(503, '同步订单候选失败');
    }
    if (!authorized()) throw reject(403, '管理权限已变化');
    if (generation !== records.version() || !recent(reply?.asOf, now(), 80_000) ||
        !Array.isArray(reply.candidates)) throw reject(503, '订单候选需要重新核实');
    observeOrders(reply);
    const list = dispatch({deviceId, allowedIds, business, domain: 'roster', request: {action: 'list'}});
    return {...list, sync: {asOf: reply.asOf, count: reply.candidates.length,
      message: '仅同步当日已出现完整编号与姓名的订单候选'}};
  }

  function dispatch({deviceId, allowedIds, business, domain, request, authorize, signal}) {
    const at = now();
    if (!center?.available(at)) throw reject(503, '广告户授权目录暂不可用');
    const admin = domain === 'roster';
    const emptyList = business && request?.action === 'list';
    if (!isCollectionAccountList(allowedIds) || !allowedIds.length && !emptyList ||
        typeof deviceId !== 'string' || !deviceId || deviceId.length > 128) throw reject(403, '设备管理范围无效');
    const full = center.accounts();
    const accounts = business ? full.filter(row => row.requestedAwemes?.size) : full;
    const allowed = new Set(business ? allowedIds.filter(id => business.has(id)) : allowedIds);
    if (business && (business.size !== accounts.length || accounts.some(row => !business.has(row.accountId)))) {
      throw reject(409, '采集范围已变化，请刷新后核对');
    }
    const action = request?.action;
    if (!admin && domain !== 'settlement' ||
        !(admin ? ['list', 'save', 'remove', 'sync'] : ['list', 'repair']).includes(action) ||
        ['list', 'sync'].includes(action) && !hasFields(request, ['action'], [])) throw reject(400, '名册请求参数无效');
    if ((admin || action !== 'list') && (!full.length || accounts.some(row => !allowed.has(row.accountId)))) {
      throw reject(403, '操作需要完整的管理范围');
    }
    if (action === 'sync') return sync(deviceId, allowedIds, business, authorize, signal);
    if (action === 'repair' && !center.ordersEnabled) throw reject(503, '订单读取未启用');
    const awemes = handles(accounts, at, allowed, business);
    const room = id => {
      const group = center.groups(at).find(group => group.room.roomId === id);
      if (!group) return settlement.find(id, allowed);
      return group.conflict ? null : {...group.room, accountIds: idsOf(group)};
    };
    const context = {accounts, at, awemes, allowed, business, room, reconfirm: settlement.reconfirm};
    if (action !== 'list') {
      if (admin) Object.assign(context, management(context), {configRoom: row => configRoom(context, row)});
      records.save(deviceId, request, context, id => settlement.queue(id, allowed, accounts, center.request));
      center.changed();
    }
    const groups = center.groups(at);
    const {settlements, truncated} = center.ordersEnabled ?
      settlement.list(allowed, at, awemes, admin, archiveScope ?? center.summary, accounts[0]?.requestedAccountsByAweme) :
      {settlements: [], truncated: false};
    const issues = diagnostics({...context, groups, settlements});
    const candidates = admin ? records.candidates(at) : [];
    const {entries, inactiveEntries} = admin ? management(context) : {entries: []};
    if (admin) {
      for (const row of entries) {
        if (row.orderAnchorId && completeName(row.orderName)) continue;
        issues.push({code: 'profile_incomplete', message: '名册缺少已核实的订单主播编号或完整姓名',
          accountIds: row.accountIds, roomIds: row.roomId ? [row.roomId] : []});
      }
      if (candidates.some(row => row.conflict)) issues.push({code: 'name_conflict',
        message: '订单候选的编号与姓名存在冲突，请核实身份后再绑定', accountIds: [], roomIds: []});
      if (lastScan?.unassigned && recent(lastScan.asOf, at, 10 * 60_000) && beijingDay(lastScan.asOf) === beijingDay(at)) {
        issues.push(unassignedIssue(lastScan.unassigned));
      }
    }
    return {asOf: at, version: records.version(), entries, truncated, ...(admin && {inactiveEntries}),
      awemes: admin ? [...awemes.values()] : [], candidates, settlements, diagnostics: issues,
      audit: admin ? records.audit() : []};
  }

  function names(at) {
    if (!records.version()) return orderNames;
    return Object.fromEntries([...records.catalogue().handles.keys()].flatMap(awemeId => {
      const row = records.lookup({awemeId}, at);
      return row ? [[awemeId, row.orderName]] : [];
    }));
  }

  return Object.freeze({orderBinding, label, entries, dispatch, names, orderDirectory, requiredAccountIds, version: records.version,
    attach(value) { center = value; },
    archiveScope(read) { archiveScope = read; },
    candidates: observeOrders,
    capture, due: settlement.due, recover: settlement.recover});
}
