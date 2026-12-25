import {openPrivateDb} from '../runtime/private-db.mjs';
import {createMarketingPairBrowser} from './marketing-pair-browser.mjs';

const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const exactId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const matches = (snapshot, scope) => snapshot && Object.entries(scope).every(([k, v]) => snapshot[k] === v);
const result = (status, note) => ({status, note});

function pairScope(operation) {
  if (operation?.edition !== 'marketing' || operation.purpose !== 'production' ||
      !label(operation.anchorId) || !label(operation.sessionId) || operation.sessionId !== operation.frozenSessionId ||
      !label(operation.requestId) || operation.cleanupRequestedAt != null || operation.cleanedAt != null ||
      !['orgalpha', 'orgbravo'].includes(operation.company) ||
      ![operation.accountId, operation.projectId, operation.promotionId].every(exactId) ||
      operation.projectId === operation.promotionId) return null;
  const {company, accountId, edition, projectId, promotionId} = operation;
  return {company, accountId, edition, projectId, promotionId};
}

function complete(snapshot, scope, at) {
  return matches(snapshot, scope) && snapshot.childrenComplete === true &&
    Array.isArray(snapshot.childIds) && snapshot.childIds.length === 1 && snapshot.childIds[0] === scope.promotionId &&
    typeof snapshot.projectEnabled === 'boolean' && typeof snapshot.promotionEnabled === 'boolean' &&
    Number.isSafeInteger(snapshot.observedAt) && snapshot.observedAt <= at && at - snapshot.observedAt < 120_000;
}

function pairBrowserScope(input, scope) {
  const {operation, anchor, signal, roomBrowser} = input;
  if (roomBrowser!==undefined && !matches(roomBrowser, {anchorId:operation.anchorId, company:scope.company, accountId:scope.accountId})) return null;
  return {...scope, anchor, signal, ...(roomBrowser!==undefined && {roomBrowser})};
}

export function createClosedAdPairControl({directory, clock = Date.now, browser = createMarketingPairBrowser()} = {}) {
  const db = openPrivateDb(directory, 'closed-ad-switches.sqlite3');
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS pair_switches (
      decision_key TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, object TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','pause')), state TEXT NOT NULL, note TEXT NOT NULL,
      project_sent INTEGER NOT NULL DEFAULT 0, promotion_sent INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS outstanding_pair_switch ON pair_switches(account) WHERE state='uncertain'`);
  const get = db.prepare('SELECT * FROM pair_switches WHERE decision_key=?');
  const pending = db.prepare("SELECT * FROM pair_switches WHERE account=? AND state='uncertain'");
  const lastForPair = db.prepare('SELECT * FROM pair_switches WHERE owner=? AND object=? ORDER BY rowid DESC LIMIT 1');
  const insert = db.prepare("INSERT OR IGNORE INTO pair_switches(decision_key,owner,account,object,action,state,note) VALUES (?,?,?,?,?,'uncertain','等待独立开关回读')");
  const settle = db.prepare(`UPDATE pair_switches SET state=?, note=? WHERE decision_key=? AND state='uncertain'
    AND project_sent=? AND promotion_sent=?`);
  const permit = Object.fromEntries(['project','promotion'].map(layer => [layer,
    db.prepare(`UPDATE pair_switches SET ${layer}_sent=1 WHERE decision_key=? AND state='uncertain' AND ${layer}_sent=0`)]));
  const working = new Map();
  let closed = false, closeWork;
  const finish = (receipt, status, note) =>
    settle.run(status, note, receipt.decision_key, receipt.project_sent, receipt.promotion_sent).changes === 1 ? result(status, note) : null;

  function partialReceipt(row, snapshot) {
    if (!row || !['uncertain','partial'].includes(row.state) || snapshot.projectEnabled || !snapshot.promotionEnabled) return null;
    const firstOnly = row.action === 'enable' ? row.promotion_sent && !row.project_sent : row.project_sent && !row.promotion_sent;
    return firstOnly ? {decisionKey: row.decision_key, action: row.action, secondLayerSent: false} : null;
  }

  async function operate(input, scope, browserScope, owner, account, object) {
    const {action, decisionKey, budgetFen, remainingFen, signal, checkAllowed, shadow} = input;
    const target = action === 'enable';
    const allowed = async () => {
      if (closed || signal?.aborted || typeof checkAllowed !== 'function') return false;
      try { return await checkAllowed() === true && !closed && !signal?.aborted; }
      catch { return false; }
    };
    const read = async () => {
      if (!await allowed()) return null;
      const started = clock();
      const snapshot = await browser.readPair(browserScope).catch(() => null);
      return snapshot?.observedAt >= started && await allowed() && complete(snapshot, scope, clock()) ? snapshot : null;
    };
    const reached = (snapshot, desired) => snapshot?.projectEnabled === desired && snapshot?.promotionEnabled === desired;
    const money = snapshot => !target || positive(budgetFen) && positive(remainingFen) &&
      budgetFen <= remainingFen && snapshot.projectBudgetFen === budgetFen;
    if (!await allowed()) return result('skipped', '本场授权或广告户权限已变化');
    const existing = get.get(decisionKey);
    if (existing && (existing.owner !== owner || existing.object !== object || existing.action !== action)) {
      return result('skipped', '本轮请求键已用于其他场次、对象或方向');
    }
    if (existing && existing.state !== 'uncertain') return result(existing.state, existing.note);
    const previous = pending.get(account);
    if (previous && previous.object !== object) return result('uncertain', '本户另有待核实的启停回执');
    let snapshot = await read();
    if (!snapshot) return result(previous ? 'uncertain' : 'skipped', '本户父子开关、唯一子单元或授权待核');
    if (previous) {
      // A later session cannot adopt an unresolved switch from an earlier grant.
      if (previous.owner !== owner) return result('uncertain', '原场次启停回执待核');
      const desired = previous.action === 'enable';
      const dispatched = previous.project_sent || previous.promotion_sent;
      let reviewed;
      if (!dispatched) {
        reviewed = reached(snapshot, desired) ? finish(previous, 'unchanged', '两层开关已达目标，原请求未发出点击许可') :
          finish(previous, 'skipped', '原请求在点击许可发出前中止');
      } else if (reached(snapshot, desired)) {
        reviewed = finish(previous, 'verified', '按原父子 ID 独立回读，目标开关均已核实');
      } else if (partialReceipt(previous, snapshot)) {
        reviewed = finish(previous, 'partial', '第一层已独立核实、第二层未发出点击许可，项目保持关闭');
      } else return result('uncertain', '已有点击许可，原父子开关尚未同时证实目标；保留原键核对');
      if (!reviewed) return result('uncertain', '原请求的点击许可在回读期间变化，请按原键重新核对');
      if (previous.decision_key === decisionKey) return reviewed;
    }
    if (reached(snapshot, target)) return {...result('unchanged', '本户新项目和单元已经处于目标状态'), snapshot};
    const expected = input.expectedSwitches ?? {projectEnabled: !target, promotionEnabled: !target};
    if (typeof expected.projectEnabled !== 'boolean' || typeof expected.promotionEnabled !== 'boolean' ||
        snapshot.projectEnabled !== expected.projectEnabled || snapshot.promotionEnabled !== expected.promotionEnabled) {
      return result('skipped', '当前父子开关与本轮决策所见原值不符');
    }
    if (snapshot.projectEnabled !== snapshot.promotionEnabled) {
      const prior = partialReceipt(lastForPair.get(owner, object), snapshot);
      if (!prior || prior.decisionKey !== input.partialReceipt?.decisionKey || prior.action !== input.partialReceipt?.action ||
          input.partialReceipt?.secondLayerSent !== false) return result('skipped', '两层开关不一致，缺少原请求的分层回执');
    }
    if (!money(snapshot)) return result('skipped', '项目当前日预算与本场核准金额或剩余额度不符');
    if (shadow !== false) return {...result('shadow', '影子演练已核对同户父子开关和本场授权'), shadow: true};
    if (!insert.run(decisionKey, owner, account, object, action).changes) {
      return result('uncertain', '本户或本轮已有启停回执，请按原键核对');
    }
    const layers = target ? ['promotion','project'] : ['project','promotion'];
    const receipt = {decision_key: decisionKey, project_sent: 0, promotion_sent: 0};
    let noClickReason = null;
    for (const layer of layers) {
      const observed = snapshot;
      if (observed[layer + 'Enabled'] === target) continue;
      const expected = {projectEnabled: observed.projectEnabled, promotionEnabled: observed.promotionEnabled};
      const lastPermit = async fresh => {
        if (fresh?.observedAt < observed.observedAt || !matches(fresh, expected) || !money(fresh) ||
            !await allowed() || !complete(fresh, scope, clock())) return false;
        const claimed = permit[layer].run(decisionKey).changes === 1;
        if (claimed) receipt[layer + '_sent'] = 1;
        return claimed;
      };
      if (!await allowed()) break;
      try {
        const reply = await browser.setPairLayerEnabled({...browserScope, layer, enabled: target, expected, budgetFen,
          remainingFen, checkAllowed: allowed, beforeClick: lastPermit});
        if (!['verified','unchanged'].includes(reply?.status)) {
          if (reply?.status === 'skipped' && label(reply.note)) noClickReason = reply.note;
          break;
        }
        snapshot = await read();
        if (!snapshot || snapshot[layer + 'Enabled'] !== target || !money(snapshot)) break;
      } catch { break; }
    }
    const final = await read();
    const dispatched = receipt.project_sent || receipt.promotion_sent;
    if (reached(final, target)) {
      const settled = dispatched ? finish(receipt, 'verified', '已按本场新建项目 ID、单元 ID 独立核实两层开关') :
        finish(receipt, 'unchanged', '两层开关已达目标，本次未发出点击许可');
      if (settled) return {...settled, snapshot: final};
    } else if (!dispatched) {
      const settled = finish(receipt, 'skipped', noClickReason ?? '本次未发出点击许可，重新核实本场条件后可再判断');
      if (settled) return settled;
    }
    const saved = get.get(decisionKey);
    return saved.state === 'uncertain' ? result('uncertain', '点击许可已经发出，父子开关仍待原键独立回读') : result(saved.state, saved.note);
  }

  return {
    async inspect(input = {}) {
      const {operation, signal, checkAllowed} = input;
      const scope = pairScope(operation);
      if (!scope || closed || signal?.aborted || typeof checkAllowed !== 'function') return null;
      const browserScope = pairBrowserScope(input, scope);
      if (!browserScope) return null;
      try {
        if (await checkAllowed() !== true || closed || signal?.aborted) return null;
        const started = clock();
        const snapshot = await browser.readPair(browserScope);
        if (!(snapshot?.observedAt >= started) || await checkAllowed() !== true || closed || signal?.aborted ||
            !complete(snapshot, scope, clock())) return null;
        const account = JSON.stringify([scope.company, scope.accountId]);
        const owner = JSON.stringify([operation.anchorId, operation.sessionId, operation.requestId]);
        const object = JSON.stringify([account, scope.edition, scope.projectId, scope.promotionId]);
        const proof = !working.has(account) && partialReceipt(lastForPair.get(owner, object), snapshot);
        return proof ? {...snapshot, partialReceipt: proof} : snapshot;
      } catch { return null; }
    },
    run(input = {}) {
      const {operation, action, decisionKey} = input, scope = pairScope(operation);
      if (closed || !scope || !label(decisionKey) || !['enable','pause'].includes(action)) {
        return Promise.resolve(result('skipped', '缺少本场正式新建父子广告的核实回执或启停授权'));
      }
      const browserScope = pairBrowserScope(input, scope);
      if (!browserScope) return Promise.resolve(result('skipped', '正式新建父子广告与本场主播房间或绑定不一致'));
      const owner = JSON.stringify([operation.anchorId, operation.sessionId, operation.requestId]);
      const account = JSON.stringify([scope.company, scope.accountId]);
      const object = JSON.stringify([account, scope.edition, scope.projectId, scope.promotionId]);
      if (working.has(account)) return Promise.resolve(result('pending', '本户上一笔启停仍在核对'));
      const job = operate(input, scope, browserScope, owner, account, object).finally(() => working.delete(account));
      working.set(account, job);
      return job;
    },
    close() {
      closed = true;
      return closeWork ??= Promise.allSettled([...working.values()]).then(() => db.close());
    }
  };
}
