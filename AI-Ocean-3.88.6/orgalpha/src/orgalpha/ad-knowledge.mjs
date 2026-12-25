import {createHash} from 'node:crypto';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId, isAccountList, isCollectionAccountList} from './server-config.mjs';
import {decodeAdArchive} from './ad-archive.mjs';
import {adBasis, createArchiveIdentity, reducedReport} from './ad-history.mjs';

export {adBasis};

const metric = n => Number.isSafeInteger(n) && n >= 0;
const time = n => metric(n) && n > 0 && n <= 8_640_000_000_000_000;
const unavailable = () => Object.assign(new Error('广告归因场次暂不可核验'), {status: 503});

function sameReport(saved, room, asOf) {
  return room?.status === 'END' && room.startedAt === saved.startedAt && room.endedAt === saved.endedAt &&
    room.awemeId === saved.awemeId && (!saved.anchorId || room.anchorId === saved.anchorId) &&
    !!adBasis(room, asOf) && room.accountIds.toSorted().join() === saved.accountIds.toSorted().join() &&
    ['mode', 'count', 'spendFen', 'targetCount', 'targetCostFen'].every(k => room.orderAnalysis[k] === saved.orderAnalysis[k]);
}

function checkedHistory(db, full) {
  const identify = createArchiveIdentity(db);
  const revisions = db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? AND revision<? ORDER BY revision');
  return function verify(item, saved) {
    const anchorId = identify(saved);
    if (!anchorId) return null;
    for (const room of full.rooms) {
      if (!room || room.roomId === saved.roomId) continue;
      if (room.awemeId === saved.awemeId && room.anchorId && room.anchorId !== anchorId ||
          room.anchorId === anchorId && room.awemeId !== saved.awemeId ||
          (room.awemeId === saved.awemeId || room.anchorId === anchorId) && room.startedAt < saved.endedAt &&
          (room.endedAt === null || room.endedAt > saved.startedAt)) return null;
    }
    let revision = 0, stamp = 0, observed = 0;
    if (item.revision) {
      for (const prior of revisions.iterate(item.roomId, item.revision)) {
        const row = decodeAdArchive(prior);
        if (!row || prior.active || prior.revision !== revision || prior.recordedAt < stamp ||
            row.observedAt < observed || row.startedAt !== saved.startedAt || row.awemeId !== saved.awemeId ||
            row.anchorId && row.anchorId !== anchorId) return null;
        revision++;
        stamp = prior.recordedAt;
        observed = row.observedAt;
      }
    }
    if (revision !== item.revision || stamp > item.recordedAt || observed > saved.observedAt) return null;
    return {...saved, anchorId};
  };
}

function experimentSettlement(revisions, item, saved, live) {
  if (!item.revision || saved.corrected || live?.corrected || saved.historyOnly ||
      saved.observedAt < saved.endedAt + 900_000 || !isAccountId(saved.anchorId)) return false;
  let revision = 0, observed = 0, recorded = 0, spend = 0, paid = 0;
  const same = ['mode', 'targetCostFen', 'targetCount'];
  for (const prior of revisions.iterate(item.roomId, item.revision)) {
    const room = decodeAdArchive(prior);
    if (!room || prior.active || prior.revision !== revision++ || room.corrected || room.historyOnly ||
        room.startedAt !== saved.startedAt || room.endedAt !== saved.endedAt || room.anchorId !== saved.anchorId ||
        room.awemeId !== saved.awemeId || room.accountIds.toSorted().join() !== saved.accountIds.toSorted().join() ||
        room.observedAt >= saved.endedAt + 900_000 || room.observedAt <= observed || prior.recordedAt < recorded ||
        !adBasis(room, prior.recordedAt) || same.some(key => room.orderAnalysis[key] !== saved.orderAnalysis[key]) ||
        room.orderAnalysis.spendFen < spend || room.orderAnalysis.count < paid) return false;
    observed = room.observedAt;
    recorded = prior.recordedAt;
    spend = room.orderAnalysis.spendFen;
    paid = room.orderAnalysis.count;
  }
  return revision === item.revision && saved.observedAt > observed && item.recordedAt >= recorded &&
    saved.orderAnalysis.spendFen >= spend && saved.orderAnalysis.count >= paid;
}

export function adRooms(db, full, accountIds, at, options) {
  const history = options?.history === true;
  if (full?.company !== 'orgalpha' || full.demo || full.health?.ordersEnabled !== false ||
      !full.health.directoryReady || full.health.collectorError || !time(full.asOf) || !time(at) ||
      full.asOf > at || at - full.asOf >= freshMs || !Array.isArray(full.rooms) || !Array.isArray(full.accounts) ||
      !(history ? isAccountList(accountIds) : isCollectionAccountList(accountIds))) throw unavailable();
  const {directoryAt} = full.health;
  if ((history || options?.liveOnly) && directoryAt !== undefined &&
      (!time(directoryAt) || directoryAt > full.asOf || at - directoryAt >= freshMs)) {
    throw unavailable();
  }
  const allowed = new Set(accountIds), links = new Map(), current = new Map(), rooms = new Map();
  const identify = options?.requireAnchor && createArchiveIdentity(db);
  const seen = new Set();
  for (const account of full.accounts) {
    if (!isAccountId(account?.accountId) || seen.has(account.accountId)) throw unavailable();
    seen.add(account.accountId);
    if (!allowed.has(account.accountId) || account.company !== undefined && account.company !== 'orgalpha' ||
        account.demo || account.valid === false || !Array.isArray(account.awemes)) continue;
    const handles = new Map();
    const valid = account.awemes.every(item => {
      if (!handle(item?.awemeId) || item.valid === false || item.demo || handles.has(item.awemeId) ||
          item.company !== undefined && item.company !== 'orgalpha' ||
          item.accountId !== undefined && item.accountId !== account.accountId) return false;
      handles.set(item.awemeId, item.anchorId);
      return true;
    });
    if (valid) links.set(account.accountId, handles);
  }
  const linked = room => room.accountIds.every(id => {
    const handles = links.get(id);
    return handles?.has(room.awemeId) && (room.status === 'END' || handles.get(room.awemeId) == null || handles.get(room.awemeId) === room.anchorId);
  });
  function accept(room, corrected) {
    if (options?.liveOnly && room.status === 'PAUSE' && room.orderAnalysis?.source === 'none') {
      if (room.adEligible === true && !room.demo && !room.incomplete && !room.mixed && !room.conflict &&
          !room.overlap && !room.adConflict && (room.company === undefined || room.company === 'orgalpha') &&
          isAccountId(room.roomId) && isAccountId(room.anchorId) && handle(room.awemeId) && time(room.startedAt) &&
          room.endedAt === null && time(room.observedAt) && room.observedAt >= room.startedAt &&
          room.observedAt <= full.asOf && at - room.observedAt < freshMs &&
          isAccountList(room.accountIds) && room.accountIds.length && linked(room)) {
        rooms.set(room.roomId, {...room, accountIds: room.accountIds.toSorted()});
      }
      return;
    }
    const a = adBasis(room, at);
    if (!a || room.observedAt > full.asOf || room.status !== 'END' && !linked(room)) return;
    if (identify && room.status !== 'END' && (!isAccountId(room.anchorId) || identify(room) !== room.anchorId)) return;
    const accountIds = room.accountIds.toSorted();
    const binding = createHash('sha256').update(JSON.stringify(['orgalpha', 'ad', 'room', room.awemeId,
      accountIds, a.targetCostFen, a.targetCount])).digest('hex');
    const reason = corrected ? '下播后订正 · 整场广告归因付费次数与同期消耗。' : '整场广告归因付费次数与同期消耗。';
    rooms.set(room.roomId, {...room, accountIds, binding, corrected, orderAnalysis: {...a, reason},
      ...(a.adAttribution && {adAttribution: a.adAttribution}),
      mature: !corrected && room.status === 'END' && room.observedAt >= room.endedAt + 900_000});
  }
  for (const room of full.rooms) {
    if (!room) continue;
    current.set(room.roomId, current.has(room.roomId) ? null : room);
  }
  for (const room of current.values()) if (room && room.status !== 'END') accept(room, !!room.corrected);
  if (options?.liveOnly || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dd_ad_archive'").get()) return rooms;
  const retained = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dd_knowledge_retained'").get();
  const older = retained ? `UNION ALL SELECT *,1 AS retained FROM dd_knowledge_retained k
    WHERE recordedAt<=$at AND (endedAt<$start OR json_extract(k.payload,'$.historyOnly')=1)
      AND NOT EXISTS(SELECT 1 FROM dd_ad_archive a WHERE a.roomId=k.roomId AND
        (a.active=1 OR a.revision>k.revision OR a.recordedAt>k.recordedAt))` : '';
  const scan = db.prepare(`SELECT *,0 AS retained FROM dd_ad_archive AS a WHERE active=1 AND endedAt>=$start AND recordedAt<=$at
    AND NOT EXISTS (SELECT 1 FROM dd_ad_archive b WHERE b.roomId=a.roomId AND b.revision>a.revision)
    ${older} ORDER BY endedAt DESC,roomId`);
  const revisions = options?.experiment && db.prepare(
    'SELECT * FROM dd_ad_archive WHERE roomId=? AND revision<? ORDER BY revision');
  const verify = (history || options?.record) && checkedHistory(db, full);
  for (const item of scan.iterate({start: beijingMidnight(beijingDay(at)) - 29 * dayMs, at})) {
    const saved = decodeAdArchive(item);
    if (!saved || !saved.accountIds.every(id => links.has(id)) || !adBasis(saved, full.asOf)) continue;
    const receipt = current.get(item.roomId);
    const quarantined = item.retained && saved.historyOnly && saved.corrected;
    const observation = quarantined && options?.record && receipt?.status === 'END' &&
      receipt.reportRegressed && receipt.orderAnalysis?.source === 'none' &&
      receipt.anchorId === saved.anchorId && receipt.awemeId === saved.awemeId &&
      receipt.startedAt === saved.startedAt && receipt.endedAt === saved.endedAt &&
      !receipt.conflict && !receipt.mixed && !receipt.overlap && !receipt.adConflict &&
      receipt.accountIds?.toSorted().join() === saved.accountIds.toSorted().join();
    if (!history && (!linked(saved) || saved.historyOnly && (!options?.replay ||
        current.has(item.roomId) && !observation))) continue;
    if (identify) {
      const anchorId = identify(saved);
      if (!anchorId) continue;
      saved.anchorId = anchorId;
    }
    const room = history ? verify(item, saved) : saved;
    if (!room || room.accountIds.some(id => {
      const anchorId = links.get(id).get(room.awemeId);
      return anchorId != null && room.anchorId && room.anchorId !== anchorId;
    })) continue;
    const live = current.get(item.roomId);
    if (!observation && current.has(item.roomId) && !sameReport(room, live, full.asOf) &&
        !(history && reducedReport(room, live, full.asOf))) continue;
    if (options?.record && !item.retained && saved.historyOnly && !saved.corrected && item.revision > 0 &&
        !live?.reportRegressed && (history || verify(item, saved))) {
      room.verifiedProcessArchive = true;
    }
    const settled = revisions && experimentSettlement(revisions, item, room, live);
    if (revisions) room.evidenceAt = item.recordedAt;
    if (settled) room.lateSettlement = true;
    const retainedReport = item.retained && (!quarantined || item.endedAt < beijingMidnight(beijingDay(at)) - 29 * dayMs);
    accept(retainedReport ? {...room, retained: true} : room, !settled && (item.revision !== 0 || !!room.corrected || !!live?.corrected));
  }
  return rooms;
}

export function adSessions(rooms, label) {
  return [...rooms.values()].filter(room => room.status === 'END').map(
    ({roomId, awemeId, accountIds, startedAt, endedAt, mature, corrected, orderAnalysis}) =>
      ({roomId, awemeId, anchorName: label({roomId, awemeId, accountIds, startedAt, endedAt}),
        accountIds, startedAt, endedAt, mature, corrected, orderAnalysis}));
}

export function matureAdSession(room, at) {
  return room?.company === 'orgalpha' && room.status === 'END' && room.mature === true && room.corrected === false &&
    isAccountId(room.anchorId) && !!room.binding && !!adBasis(room, at) &&
    time(room.availableAt) && room.availableAt >= room.endedAt + 900_000 && room.availableAt <= at &&
    room.observedAt >= room.endedAt + 900_000;
}
