import {openPrivateDb} from '../runtime/private-db.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {maxClickWindowMs} from '../dashboard/platform-page.mjs';
import {createAutonomousSwitchBrowser} from './autonomous-switch-browser.mjs';

const id = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && !/\p{Cc}/u.test(value);
const result = (status,note) => ({status,note});
const sameAccount = (a,b) => a?.company === b.company && a.accountId === b.accountId;
const effective = snapshot => snapshot.projectEnabled && (snapshot.edition === 'standard' || snapshot.promotionEnabled);
const roomMatches = input => input.roomBrowser && sameAccount(input.roomBrowser,input) &&
  input.roomBrowser.anchorId === input.anchorId;
const accountSelected = input => companies.includes(input?.company) && id(input.accountId) && label(input.anchorId) &&
  label(input.sessionId) && roomMatches(input);
const selection = input => accountSelected(input) && ['standard','marketing'].includes(input.edition);
function reached(snapshot, enabled, parentSent = false) {
  if (snapshot.edition === 'standard') return snapshot.projectEnabled === enabled;
  if (!enabled) return snapshot.promotionEnabled === false;
  return snapshot.promotionEnabled && snapshot.projectEnabled && (!parentSent || snapshot.siblingsOff === true);
}
const authorized = async input => {
  if (input.signal?.aborted || typeof input.checkAllowed !== 'function') return false;
  try { return await input.checkAllowed() === true && !input.signal?.aborted; }
  catch { return false; }
};

export function createAutonomousSwitch({directory,clock = Date.now,browser = createAutonomousSwitchBrowser()} = {}) {
  const db = openPrivateDb(directory,'autonomous-switches.sqlite3');
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS switches (
      key TEXT PRIMARY KEY, company TEXT NOT NULL, account TEXT NOT NULL, owner TEXT NOT NULL,
      edition TEXT NOT NULL, ad TEXT NOT NULL, project TEXT NOT NULL, enabled INTEGER NOT NULL,
      state TEXT NOT NULL, note TEXT NOT NULL, project_sent INTEGER NOT NULL DEFAULT 0,
      promotion_sent INTEGER NOT NULL DEFAULT 0, permit_until INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS outstanding_per_account ON switches(company,account) WHERE state='uncertain'`);
  const pending = db.prepare("SELECT * FROM switches WHERE company=? AND account=? AND state='uncertain'");
  const byKey = db.prepare('SELECT * FROM switches WHERE key=?');
  const insert = db.prepare("INSERT INTO switches(key,company,account,owner,edition,ad,project,enabled,state,note) VALUES (?,?,?,?,?,?,?,?,'uncertain','正在提交前核对')");
  const markSent = Object.fromEntries(['project','promotion'].map(layer => [layer,db.prepare(
    `UPDATE switches SET ${layer}_sent=1,permit_until=? WHERE key=? AND state='uncertain' AND ${layer}_sent=0`)]));
  const finish = db.prepare("UPDATE switches SET state=?,note=? WHERE key=? AND state='uncertain'");
  const active = new Set();
  const lifetime = new AbortController();
  let closed = false,closePromise;

  function settle(key,status,note) {
    finish.run(status,note,key);
    return result(status,note);
  }

  async function listing(input) {
    const missing = issue => ({ads:[],complete:false,readAt:null,issue});
    if (!selection(input) || !await authorized(input)) return missing('本场主播、广告户或盘点授权已变化。');
    try {
      const started = clock();
      const data = await browser.list(input);
      if (!sameAccount(data,input) || data.edition !== input.edition || !Number.isSafeInteger(data.readAt) ||
          data.readAt < started || data.readAt > clock() || !Array.isArray(data.ads) || typeof data.complete !== 'boolean' ||
          data.ads.some(row => !id(row?.id) || typeof row.enabled !== 'boolean' ||
            (input.edition === 'marketing' && (!id(row.projectId) || row.projectId === row.id))) ||
          new Set(data.ads.map(row => row.id)).size !== data.ads.length || !await authorized(input)) {
        return missing('本户全量清单的对象、读取时点或权限待核。');
      }
      return {ads:data.ads.map(({id,projectId,enabled}) => ({id,...(projectId && {projectId}),enabled})),
        complete:data.complete,readAt:data.readAt,...(data.issue && {issue:data.issue})};
    } catch (error) { return missing(error.message || '本户广告清单读取失败。'); }
  }

  async function inspect(input) {
    if (!await authorized(input)) throw new Error('本场已有授权或绑定已变化。');
    const start = clock();
    const row = await browser.inspect(input);
    if (!row || !sameAccount(row,input) || row.edition !== input.edition || row.projectId !== input.projectId ||
        typeof row.projectEnabled !== 'boolean' || !Number.isSafeInteger(row.observedAt) ||
        row.observedAt < start || row.observedAt > clock() || !await authorized(input)) throw new Error('广告身份、开关或授权待复核。');
    if (row.edition === 'marketing' && (row.promotionId !== input.adId || typeof row.promotionEnabled !== 'boolean' ||
        row.childrenComplete !== true || !Array.isArray(row.childIds) || !row.childIds.includes(input.adId) ||
        typeof row.siblingsOff !== 'boolean')) throw new Error('标准版父子开关与单元归属待复核。');
    return row;
  }

  async function readOriginal(input, row) {
    if (!row.project_sent && !row.promotion_sent) return settle(row.key,'skipped','原请求在浏览器收到点击许可前中断。');
    if (row.permit_until > clock()) return result('uncertain','原请求的一次性点击许可仍待回读。');
    const scope = {...input,adId:row.ad,edition:row.edition,projectId:row.project};
    const after = await inspect(scope);
    if (reached(after,Boolean(row.enabled),Boolean(row.project_sent))) {
      return settle(row.key,'verified',row.edition === 'marketing' && !row.enabled ?
        '按原户、父项目和单元 ID 独立回读，目标单元开关已关闭。' : '已按原请求的账户和广告 ID 刷新回读到目标开关。');
    }
    if (row.edition === 'marketing' && row.enabled && row.promotion_sent && !row.project_sent &&
        after.promotionEnabled && !after.projectEnabled) {
      return settle(row.key,'skipped','按原键确认单元已开启、父项目许可未发出；该广告仍未投放。');
    }
    return result('uncertain','原请求已发出过点击许可，开关尚待按原 ID 回读。');
  }

  async function operate(input) {
    const enabled = input.action === 'enable';
    const key = input.decisionKey;
    const owner = JSON.stringify([input.anchorId,input.sessionId]);
    if (!await authorized(input)) return result('skipped','本场自主托管授权已变化。');
    const existing = byKey.get(key);
    if (existing && (existing.owner !== owner || existing.company !== input.company || existing.account !== input.accountId ||
        existing.edition !== input.edition || existing.ad !== input.adId || existing.enabled !== Number(enabled) ||
        input.projectId != null && input.projectId !== existing.project)) return result('skipped','原请求键已绑定其他场次、广告或方向。');
    if (existing && existing.state !== 'uncertain') return result(existing.state,existing.note);
    const previous = pending.get(input.company,input.accountId);
    if (previous) {
      try {
        const reviewed = await readOriginal(input,previous);
        if (previous.key === key || reviewed.status === 'uncertain') return reviewed;
        return result('skipped','已按原请求核对本户上一笔开关，本轮留给下一次判断。');
      } catch { return result('uncertain','本户原开关请求尚待回读。'); }
    }
    let projectId = input.edition === 'standard' ? input.adId : input.projectId;
    if (!projectId) {
      const {ads,issue} = await listing(input);
      projectId = ads.find(row => row.id === input.adId)?.projectId;
      if (!projectId) return result('skipped',issue ?? '标准版单元的本户父项目尚未核实。');
    }
    input = {...input,projectId,enabled};
    let before = await inspect(input);
    insert.run(key,input.company,input.accountId,owner,input.edition,input.adId,projectId,Number(enabled));
    if (reached(before,enabled)) return settle(key,'unchanged','已刷新核实该广告当前处于目标状态。');
    if (typeof input.expected === 'boolean' && input.expected !== effective(before)) return settle(key,'skipped','广告当前开关已与本轮判断所见原值不同。');
    if (input.edition === 'marketing' && enabled && !before.projectEnabled && !before.siblingsOff) {
      return settle(key,'skipped','开启父项目会带动其他开启或状态待核的单元。');
    }
    const layers = input.edition === 'standard' ? ['project'] : enabled ? ['promotion','project'] : ['promotion'];
    for (const layer of layers) {
      if (before[layer+'Enabled'] === enabled) continue;
      const checkAllowed = () => authorized(input);
      const beforeClick = async fresh => {
        if (!fresh || fresh.edition !== before.edition || !sameAccount(fresh,input) || fresh.projectId !== projectId ||
            fresh.projectEnabled !== before.projectEnabled || fresh.disabled || (input.edition === 'marketing' &&
            (fresh.promotionId !== input.adId || !fresh.childrenComplete || fresh.promotionEnabled !== before.promotionEnabled ||
            (enabled && !fresh.projectEnabled && !fresh.siblingsOff))) || !await checkAllowed()) return false;
        return markSent[layer].run(clock()+maxClickWindowMs,key).changes === 1;
      };
      let reply;
      const permitDeadline = () => byKey.get(key).permit_until;
      try { reply = await browser.apply({...input,layer,before,checkAllowed,beforeClick,permitDeadline}); }
      catch { /* The durable permit records whether the browser could have clicked. */ }
      const receipt = byKey.get(key);
      if (!receipt.project_sent && !receipt.promotion_sent) return settle(key,'skipped',reply?.note ?? '本场权限或原开关已变化，未发出点击许可。');
      let after;
      try { after = await inspect(input); }
      catch { return result('uncertain','已发出点击许可，原户广告的独立回读仍待核实。'); }
      if (reached(after,enabled,Boolean(receipt.project_sent)) && (input.edition === 'standard' || layer === 'project' ||
          after.projectEnabled === before.projectEnabled)) return settle(key,'verified','已按完整账户和广告 ID 独立刷新到目标状态。');
      if (input.edition === 'marketing' && enabled && layer === 'promotion' && after.promotionEnabled &&
          !after.projectEnabled && after.siblingsOff && receipt.promotion_sent) {
        before = after;
        continue;
      }
      if (input.edition === 'marketing' && enabled && receipt.promotion_sent && !receipt.project_sent && after.promotionEnabled && !after.projectEnabled) {
        return settle(key,'skipped','单元已开启，父项目未取得许可；该广告仍未投放。');
      }
      if (reply?.status === 'skipped' && after[layer+'Enabled'] === before[layer+'Enabled']) {
        return settle(key,'skipped',reply.note ?? '浏览器确认未点击，独立回读该层仍为原值。');
      }
      return result('uncertain','点击许可已发出，当前开关仍待按原请求核实。');
    }
    return result('uncertain','原请求的分层执行回执待核实。');
  }

  async function run(input) {
    if (!selection(input) || !label(input.decisionKey) || !id(input.adId) || !['enable','pause'].includes(input.action) ||
        input.expected != null && typeof input.expected !== 'boolean' || input.projectId != null &&
        (!id(input.projectId) || (input.edition === 'standard' ? input.projectId !== input.adId : input.projectId === input.adId))) {
      return result('skipped','本场主播、户号、版本、广告 ID 或操作无效。');
    }
    try { return await withAccountLock(input,() => result('pending','本户另一笔自主开关仍在执行。'),() => operate(input)); }
    catch (error) {
      return result(byKey.get(input.decisionKey)?.state === 'uncertain' ? 'uncertain' : 'skipped',error.message);
    }
  }

  async function withAccountLock(input,onBusy,work) {
    // This OS-backed lease is released on process exit. Sent permits survive in the receipt DB.
    const lock = openPrivateDb(directory,'autonomous-lock-'+input.company+'-'+input.accountId+'.sqlite3');
    try {
      try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); }
      catch (error) {
        if (error.errcode !== 5) throw error;
        return onBusy();
      }
      return await work();
    } finally { lock.close(); }
  }

  async function reconcilePending(input) {
    if (!accountSelected(input) || !await authorized(input)) return null;
    const current = () => pending.get(input.company,input.accountId);
    if (!current()) return null;
    const display = (row,review) => {
      if (!row) return null;
      if (row.owner !== JSON.stringify([input.anchorId,input.sessionId])) {
        const unresolved = ['uncertain','pending'].includes(review.status);
        return {action:'readback',status:review.status,note:unresolved ? '本户先前的开关回执仍待核实。' : '本户先前的开关回执已核实。'};
      }
      return {action:'readback',...review,adId:row.ad,projectId:row.project,edition:row.edition};
    };
    return withAccountLock(input,() => display(current(),result('pending','本户开关操作尚在执行。')),async () => {
      const row = current();
      if (!row || !await authorized(input)) return null;
      let review;
      try { review = await readOriginal(input,row); }
      catch { review = result('uncertain','本户原开关回执仍待独立核实。'); }
      return await authorized(input) ? display(row,review) : null;
    });
  }

  function track(work,input) {
    const signal = input?.signal ? AbortSignal.any([input.signal,lifetime.signal]) : lifetime.signal;
    const job = work({...input,signal});
    active.add(job);
    return job.finally(() => active.delete(job));
  }
  return {
    reconcile:input => closed ? Promise.resolve(null) : track(reconcilePending,input),
    list:input => closed ? Promise.resolve({ads:[],complete:false,readAt:null,issue:'托管已结束。'}) : track(listing,input),
    run:input => closed ? Promise.resolve(result('skipped','托管已结束。')) : track(run,input),
    close() {
      closed = true;
      lifetime.abort();
      return closePromise ??= Promise.allSettled([...active]).then(() => db.close());
    }
  };
}
