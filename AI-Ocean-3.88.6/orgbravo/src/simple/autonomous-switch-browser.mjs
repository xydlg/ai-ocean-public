import {setTimeout as delay} from 'node:timers/promises';
import {maxClickWindowMs} from '../dashboard/platform-page.mjs';
import {withProjectSwitchBrowser} from '../dashboard/platform.mjs';
import {createMarketingPairBrowser,withMarketingPairBrowser} from './marketing-pair-browser.mjs';
import {captureRoomInventory} from './room-browser-read.mjs';

// A collection worker can hold the account lease for several minutes. Wait for
// its lease only while no browser operation has started. Never retry a click.
export async function waitForAutonomousBrowser(connect, input, work, {retryMs = 1_500, timeoutMs = 120_000} = {}) {
  const deadline = Date.now()+timeoutMs;
  let acquired = false;
  const acquiredWork = work && ((...args) => {
    acquired = true;
    return work(...args);
  });
  for (;;) {
    input.signal?.throwIfAborted();
    try {
      return await connect(input,acquiredWork);
    } catch (error) {
      if (acquired || !['EGO_ACCOUNT_BUSY','EGO_ROOM_BUSY'].includes(error.code) || Date.now() >= deadline) throw error;
      await delay(Math.min(retryMs,deadline-Date.now()),undefined,{signal:input.signal});
    }
  }
}

export function createAutonomousSwitchBrowser({pair = createMarketingPairBrowser({useBrowser:(input,work) =>
  waitForAutonomousBrowser(withMarketingPairBrowser,input,work)}),
  smart = (input,work) => waitForAutonomousBrowser(withProjectSwitchBrowser,input,work),
  inventory = captureRoomInventory} = {}) {
  function pairInput(input) {
    return {...input,promotionId:input.adId};
  }

  async function list(input) {
    if (input.edition === 'marketing') return pair.listAutonomous(input);
    // This operation is read-only and can be repeated on a transient lease conflict.
    const value = await waitForAutonomousBrowser(inventory,{...input.roomBrowser,signal:input.signal,openingOnly:true});
    const rows = value.projectSwitches?.rows;
    const ads = (rows ?? []).filter(row => typeof row.enabled === 'boolean').map(({id,enabled}) => ({id,enabled}));
    const complete = value.projectComplete === true && Array.isArray(rows) && ads.length === rows.length;
    return {company:input.company,accountId:value.accountId,edition:input.edition,ads,complete,
      readAt:value.readAt,...(!complete && {issue:'智擎全量项目清单或部分开关待核实。'})};
  }

  async function inspect(input) {
    if (input.edition === 'marketing') return pair.readAutonomous(pairInput(input));
    return smart({...input,reconcileOnly:true}, async call => {
      const row = await call('read',{projectId:input.adId});
      if (typeof row?.observed !== 'boolean' || typeof row.disabled !== 'boolean') throw new Error('智擎项目开关回执无效');
      return {company:input.company,accountId:input.accountId,edition:input.edition,projectId:input.adId,
        projectEnabled:row.observed,disabled:row.disabled,observedAt:Date.now()};
    });
  }

  async function apply(input) {
    const {layer,enabled,before,checkAllowed,beforeClick} = input;
    if (input.edition === 'marketing') {
      return pair.setAutonomousLayer({...pairInput(input),expected:before,beforeClick,checkAllowed});
    }
    return smart(input,async (call,gatedClick) => {
      // Refresh and locate the complete ID even when it is on a later page.
      const row = await call('read',{projectId:input.adId});
      if (row.disabled || row.observed !== before.projectEnabled || row.observed === enabled || layer !== 'project') {
        return {status:'skipped',note:'智擎项目当前开关已变化或不可操作。'};
      }
      let issued = false;
      const result = await gatedClick({projectId:input.adId,expected:row.observed},async (issue,signal) => {
        if (signal.aborted || !await checkAllowed() || !await beforeClick(before) || !await checkAllowed() || signal.aborted) return;
        const now = Date.now(), expiresAt = Math.min(now+maxClickWindowMs,input.permitDeadline());
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return;
        issued = true;
        issue(expiresAt,expiresAt-now);
      });
      return {status:issued && result?.clicked !== false ? 'uncertain' : 'skipped', clicked:result?.clicked};
    });
  }
  return {list,inspect,apply};
}
