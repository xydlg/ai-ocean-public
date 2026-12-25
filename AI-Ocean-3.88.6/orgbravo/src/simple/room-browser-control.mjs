import {openRoomBrowser, withRoomBrowser} from './room-browser-space.mjs';
import {prepareRoomList, restoreRoomSmartList, verifyRoomListAccount} from './room-browser-read-page.mjs';

const dayInBeijing = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai'});
const unavailable = message => Object.assign(new Error(message), {code:'EGO_ROOM_CONTROL_UNAVAILABLE'});

export function withRoomControlSpace(request, run, {write = false} = {}) {
  const {anchorId, anchor, company, accountId, profileId} = request.roomBrowser ?? {};
  if (accountId !== request.accountId || (request.company != null && company !== request.company)) {
    throw unavailable('调控指令与主播房间的企业或完整户号不一致。');
  }
  return withRoomBrowser({anchorId, anchor, company, accountId, profileId, signal:request.signal}, run, {write, create:false});
}

export async function openRoomSwitchPage(api, request) {
  const {roomBinding, accountId, operation} = request;
  if (roomBinding?.accountId !== accountId || !['click', 'read'].includes(operation) ||
      (operation === 'click' && roomBinding.write !== true)) {
    throw unavailable('智擎开关指令与本户的房间控制许可不一致。');
  }
  const room = await openRoomBrowser(api, roomBinding);
  await prepareRoomList(room, 'smart', {accountId, statDate:dayInBeijing.format(Date.now())}, {requirePreviouslyVerified:true});
  const check = async () => {
    const live = await room.checkPage('smart');
    if (live.accountId !== accountId || live.route !== 'smartList') throw unavailable('主播房间的智擎页或完整户号已变化。');
  };
  await check();
  return {page:room.pages.smart, check};
}

export async function withRoomMarketingPages(api, binding, scope, destinations, run) {
  const {company, accountId} = scope;
  if (binding?.company !== company || binding.accountId !== accountId) {
    throw unavailable('标准版父子广告与主播房间的企业或完整户号不一致。');
  }
  const room = await openRoomBrowser(api, binding);
  const target = {accountId, statDate:dayInBeijing.format(Date.now())};
  const options = {requirePreviouslyVerified:true};
  await prepareRoomList(room, 'smart', target, options);
  await prepareRoomList(room, 'legacy', target, options);
  const legacy = await room.checkPage('legacy', {clean:true});
  const legacyList = await verifyRoomListAccount(legacy.page, 'legacy', accountId, {address:legacy.tab.url});
  const pages = {project:room.pages.smart, promotion:room.pages.legacy};
  const check = async () => {
    const [project, promotion] = await Promise.all([
      room.checkPage('smart', {allowLegacyProject:true}), room.checkPage('legacy'),
    ]);
    if (project.temporary?.accountId !== accountId || project.route !== 'legacyProject' || project.accountId !== accountId ||
        promotion.accountId !== accountId || promotion.route !== 'legacyList') {
      throw unavailable('主播房间的标准版父子列表或标签归属已变化。');
    }
  };
  let value, operationError;
  try {
    await prepareRoomList(room, 'legacy', target, {...options, destination:destinations.promotion});
    await room.beginLegacyProject();
    // The restart record is durable before the smart page leaves its list.
    await pages.project.goto(destinations.project, {timeout:20_000});
    const project = await room.checkPage('smart', {allowLegacyProject:true});
    await verifyRoomListAccount(project.page, 'legacy', accountId, {address:project.tab.url});
    await check();
    value = await run(pages, check);
    await check();
    return value;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    // If the worker stops or a confirmation remains, the next safe read can
    // recover from the durable borrow record after ownership and DOM checks.
    try {
      await restoreRoomSmartList(room);
      await prepareRoomList(room, 'legacy', target, {...options, destination:legacyList});
    } catch (restoreError) {
      const operationNote = operationError?.message ?? value?.note;
      if (!operationNote) throw restoreError;
      const errors = operationError ? [operationError,restoreError] : [restoreError];
      throw Object.assign(new AggregateError(errors, `${operationNote} 房间采集页恢复失败。${restoreError.message}`),
        {code:'EGO_ROOM_CONTROL_UNAVAILABLE'});
    }
  }
}
