import {isDeepStrictEqual} from 'node:util';
import {digestOf} from './create-premium-model.mjs';
import {normalizeBidTerms} from './amount-actions.mjs';

// Values crossing the dashboard, receipt ledger and controlled page. Amounts stay in
// integer fen here. A platform-reported zero, false, unknown and absent stay distinct.
const supportedManagedKinds = new Set(['budget','bid','materialSwitch','premiumSwitch','premiumRate','createPremium']);
const numeric = value => typeof value==='string' && /^\d{1,180}$/u.test(value);
const hash = value => typeof value==='string' && /^[0-9a-f]{64}$/u.test(value);
const fen = value => Number.isSafeInteger(value) && value>=0;
const rate = value => typeof value==='string' && value.length<=64 && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u.test(value);
const record = value => value!==null && typeof value==='object' && !Array.isArray(value);
const id = value => typeof value==='string' && value.length<=180 && !!value.trim() && value.trim()===value && !/[\x00-\x1f\x7f]/u.test(value);
export const capNote = (value, fallback='')=>String(value??fallback).slice(0,650);
export function remainingGrant(deadline,wall,steady) {
  const then=performance.now(),now=Date.now(),elapsed=then-steady;
  if (now<wall || !Number.isFinite(elapsed) || elapsed<0) return null;
  const validForMs=Math.floor(Math.min(deadline-now,deadline-wall-elapsed));
  // The ledger consumes real elapsed time even when Date.now() hasn't advanced
  // by a whole millisecond. Give the dashboard and browser the shorter pair.
  return validForMs>0?{expiresAt:now+validForMs,validForMs,wall:now,steady:then}:null;
}
export function managedValues(action) {
  if (action.kind==='budget' || action.kind==='bid') return [action.expectedFen,action.targetFen];
  if (action.kind==='materialSwitch' || action.kind==='premiumSwitch') return [action.expectedEnabled,action.targetEnabled];
  if (action.kind==='premiumRate') return [action.expectedRate,action.targetRate];
  if (action.kind==='createPremium') return [null,action.paramsDigest];
  throw new TypeError('未知的受托动作类型。');
}
export function validObservation(action,value) {
  switch (action.kind) {
    case 'budget': case 'bid': return fen(value);
    case 'materialSwitch': case 'premiumSwitch': return typeof value==='boolean';
    case 'premiumRate': return rate(value);
    case 'createPremium': return value===null || numeric(value);
    default: return false;
  }
}
function copy(value) {
  // Only data from a frozen server proposal crosses the static module boundary.
  // No browser program, selectors, callbacks, socket path or custom module is accepted.
  const json=JSON.stringify(value,(key,part)=>{
    if (['__proto__','constructor','prototype','socketPath','selector','confirmSelector','script','shell','command',
      'modulePath','moduleUrl','submitUrl','endpoint','pageClock','grant','browserPermit'].includes(key) ||
      typeof part==='function' || typeof part==='bigint' || (typeof part==='number' && !Number.isFinite(part))) {
      throw new TypeError('动作包含不允许的执行参数。');
    }
    return part;
  });
  if (!json || Buffer.byteLength(json)>2*1024*1024) throw new TypeError('动作数据缺失或超过容量上限。');
  return JSON.parse(json);
}
export function managedScope(request) {
  const action=copy(request.action);
  if (!record(action) || !supportedManagedKinds.has(action.kind) || action.edition!=='standard' ||
      request.browserEdition!=null && request.browserEdition!=='zhiqing' ||
      !numeric(action.accountId) || !numeric(action.projectId) || action.accountId!==request.accountId ||
      request.projectId!=null && request.projectId!==action.projectId ||
      request.kind!=null && request.kind!==action.kind || !id(request.sessionId)) {
    throw new TypeError('动作与本户智擎项目、场次或类型绑定不一致。');
  }
  const material=action.kind==='materialSwitch',task=['premiumSwitch','premiumRate'].includes(action.kind);
  if ((material?!numeric(action.materialId):action.materialId!=null) || (task?!numeric(action.taskId):action.taskId!=null)) {
    throw new TypeError('动作与完整子对象 ID 的类型绑定不一致。');
  }
  const [expected,target]=managedValues(action);
  if (action.kind==='createPremium') {
    if (!id(action.intentId) || !hash(action.paramsDigest) || !hash(action.templateDigest) ||
        !record(action.params) || action.before?.complete!==true || action.before.accountId!==action.accountId ||
        action.before.projectId!==action.projectId || !Array.isArray(action.before.ids) ||
        action.before.ids.length>20000 || !action.before.ids.every(numeric) ||
        new Set(action.before.ids).size!==action.before.ids.length || !Number.isSafeInteger(action.before.readAt) || action.before.readAt<=0 || digestOf(action.params)!==action.paramsDigest) {
      throw new TypeError('创建意图缺少可核实的参数摘要、模板或本户父项目的完整前清单。');
    }
  } else if (!validObservation(action,expected) || !validObservation(action,target) || expected===target) {
    throw new TypeError('动作原值或目标值的类型、单位或变化不明确。');
  }
  return action;
}
export function managedBinding(request,action) {
  const raw=request.bookReq??request.bookRequest;
  if (!record(raw) || request.bookReq && request.bookRequest && request.bookReq!==request.bookRequest &&
      JSON.stringify(request.bookReq)!==JSON.stringify(request.bookRequest)) throw new TypeError('缺少或存在冲突的场次收据绑定。');
  const q=structuredClone(raw),[expected,target]=managedValues(action);
  const source=request.source==='confirmed'?'confirm':request.source;
  // The proposal and its one-off authorization must already carry the same
  // pricing terms. A later editor can corroborate them, never create them.
  if (action.kind==='bid' && (request.reconcileOnly!==true || q.bidTerms!=null && action.bidTerms!=null)) {
    bidBefore(action,{bidTerms:q.bidTerms});
  }
  if (q.lastMaterialDigest!=null && (action.kind!=='materialSwitch' || target!==false || q.source!=='confirm' ||
      !hash(q.lastMaterialDigest) || q.lastMaterialDigest!==q.proposalDigest) ||
      action.lastMaterialDigest!=null && q.lastMaterialDigest!==action.lastMaterialDigest ||
      action.lastMaterialConfirmed===true && !q.lastMaterialDigest) {
    throw new TypeError('暂停最后可投素材的明确确认与原键账户、动作或提案摘要不符。');
  }
  if (q.sessionId!==request.sessionId || q.key!==request.key || !id(q.key) ||
      q.accountId!==action.accountId || q.projectId!==action.projectId || q.kind!==action.kind ||
      q.expected!==expected || q.target!==target || !['confirm','auto'].includes(q.source) ||
      request.proposalDigest!=null && request.proposalDigest!==q.proposalDigest ||
      request.roundId!=null && request.roundId!==q.roundId ||
      source!=null && q.source!==source || request.revision!=null && q.revision!==request.revision ||
      !Number.isSafeInteger(q.revision) || q.revision<1 || !Number.isSafeInteger(q.expiresAt) ||
      !isDeepStrictEqual(q.assetEvidence??null,action.assetEvidence??null) || !id(q.roundId) || !hash(q.proposalDigest) || (q.materialId??null)!==(action.materialId??null) ||
      (q.taskId??null)!==(action.taskId??null) || (action.kind==='createPremium' &&
        (q.intentId!==action.intentId || q.templateDigest!==action.templateDigest || !isDeepStrictEqual(q.before,action.before) || q.source!=='confirm'))) {
    throw new TypeError('已授权收据与本次动作的场次、原键、对象、原值或目标绑定不一致。');
  }
  return q;
}
export function alreadyReached(action,observed,back={}) {
  if (back.verified===false || !validObservation(action,observed)) return false;
  if (action.kind==='createPremium') return back.verified===true && numeric(back.createdId) &&
    observed===back.createdId && !action.before.ids.includes(observed);
  return observed===managedValues(action)[1];
}
export function observedReceipt(action,row) {
  if (row.observed==null) return undefined;
  if (action.kind==='budget' || action.kind==='bid') {
    if (typeof row.observed==='number') return fen(row.observed)?row.observed:undefined;
    const m=/^(\d+)(?:\.(\d{1,2}))?$/u.exec(row.observed);
    if (m){const v=Number(m[1]+(m[2]??'').padEnd(2,'0')); if(fen(v)) return v;}
  } else if (action.kind==='materialSwitch' || action.kind==='premiumSwitch') {
    if (row.observed==='on' || row.observed===true) return true;
    if (row.observed==='off' || row.observed===false) return false;
  } else if (action.kind==='createPremium') return numeric(row.createdId)?row.createdId:undefined;
  else if (validObservation(action,row.observed)) return row.observed;
}

// The two trusted rounds, signed action, ledger and prepared editor all use
// the same three bounded values. Missing data only permits a draft or a read.
export function bidBefore(action,before) {
  if (action.kind!=='bid') {
    if (before!=null) throw new Error('其他动作不能附加出价口径。');
    return undefined;
  }
  const v=before?.bidTerms;
  if (!record(before) || Object.keys(before).length!==1 || !isDeepStrictEqual(v,action.bidTerms)) {
    throw new Error('原键与页面的优化目标、计价口径或步长缺失或已变化。');
  }
  return {bidTerms:normalizeBidTerms(v)};
}

export function missingDispatch(request,row) {
  const recorded=request.knownDispatched===true || Number.isSafeInteger(request.knownDispatchedAt) || request.knownClicked===true;
  if (recorded && !row?.dispatchedAt) return {status:'uncertain',clicked:typeof request.knownClicked==='boolean'?request.knownClicked:null,
    note:'公司库已记录本键派发或点击，但平台账本无匹配派发记录。请核对原账本，不得重新提交。'};
  if (typeof request.knownClicked==='boolean' && typeof row?.clicked==='boolean' && row.clicked!==request.knownClicked) {
    return {status:'uncertain',clicked:null,note:'公司库和原键账本记录的浏览器点击证据冲突，请人工核对。'};
  }
  return null;
}
