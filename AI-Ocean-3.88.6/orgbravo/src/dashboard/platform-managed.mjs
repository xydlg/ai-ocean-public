import {randomUUID} from 'node:crypto';
import {alreadyReached,bidBefore,capNote,managedBinding,managedScope,missingDispatch,observedReceipt,remainingGrant,validObservation} from './platform-managed-scope.mjs';

function deferredReview(action,back,row,now) {
  if (action.kind!=='budget' || back.deferred!=='nextBeijingDay' || back.verified!==false) return {};
  const at=typeof row.dispatchedAt==='string' && /(?:Z|[+-]\d\d:\d\d)$/u.test(row.dispatchedAt)?Date.parse(row.dispatchedAt):NaN;
  if (!Number.isSafeInteger(at) || at>now) return {};
  const day=86400000,offset=8*3600000,recheckAt=(Math.floor((at+offset)/day)+1)*day-offset;
  return now<recheckAt?{recheckAt}:{};
}
const combined = (a,b) => a && b ? AbortSignal.any([a,b]) : a??b;
function permission(request,signal,until) {
  return async()=>{
    signal?.throwIfAborted();
    if (until!=null && Date.now()>=until) throw new Error('本次动作许可已到期。');
    if (request.checkReportAccess && await request.checkReportAccess(signal)!==true) throw new Error('无法核实本户的报表权限。');
    if (typeof request.checkAllowed!=='function' || await request.checkAllowed()!==true) throw new Error('本次动作的范围、版本或授权已变化。');
    signal?.throwIfAborted();
    if (until!=null && Date.now()>=until) throw new Error('本次动作许可已到期。');
  };
}
export async function draftAction(request,useAccount) {
  const action=managedScope(request),signal=combined(request.signal,request.permissionSignal);
  const allowed=permission(request,signal,request.expiresAt);
  let started=false;
  try {
    await allowed();
    return await useAccount({...request,signal},async call=>{
      await allowed();
      started=true;
      const result=await call('managedDraft',{action},signal);
      if (result?.submitted!==false || !['draft','handoff','skipped'].includes(result.status)) throw Error('浏览器未返回未提交的草稿回执。');
      return result;
    });
  } catch(error) {
    return {status:started?'handoff':'skipped',submitted:false,note:capNote(error.message),...(error.code && {code:error.code})};
  }
}
function clickEvidence(row,known) {
  if (!row?.dispatchedAt) return false;
  const saved=typeof row.clicked==='boolean'?row.clicked:null;
  if (saved!==null && typeof known==='boolean' && known!==saved) throw new Error('场次与原键账本的点击证据冲突，请人工核对。');
  return saved??(typeof known==='boolean'?known:null);
}
function terminal(action,row,known) {
  if (!row || !['verified','skipped'].includes(row.status)) return null;
  const observed=observedReceipt(action,row),createdId=row.createdId;
  const dup=action.kind==='createPremium' && (row.duplicateDetected===true || row.duplicateId);
  const reached=!dup && alreadyReached(action,observed,{verified:true,createdId});
  const clicked=clickEvidence(row,known);
  if (row.status==='verified' && !reached) throw new Error('原收据未核实同一对象目标值，请按原键核对账本。');
  return {status:reached?(clicked===false?'unchanged':'verified'):'skipped',clicked,observed:action.kind==='createPremium' && !reached?null:observed,note:capNote(row.note),
    ...(dup && {duplicateDetected:true,...(row.duplicateId && {duplicateId:row.duplicateId})}),
    ...(action.kind==='createPremium' && row.status==='skipped' && row.dispatchedAt && {absenceVerified:true}),
    ...(action.kind==='createPremium' && reached && {createdId})};
}
export async function executeAction(request,{ledger,useAccount,maxWindow}) {
  const action=managedScope(request),q=managedBinding(request,action);
  delete action.duplicateId;
  delete action.duplicateDetected;
  delete action.lastMaterialConfirmed;
  delete action.lastMaterialDigest;
  if (q.lastMaterialDigest) {
    action.lastMaterialConfirmed=true;
    action.lastMaterialDigest=q.lastMaterialDigest;
  }
  action.source=q.source;
  action.proposalDigest=q.proposalDigest;
  const recover=request.reconcileOnly===true;
  const bidWasBound=row=>{
    if (action.kind!=='bid') return true;
    if (!q.bidTerms || !row?.before) return false;
    try {bidBefore(action,row.before);return true;} catch {return false;}
  };
  const settled=(row,known)=>{
    if (row?.status==='verified' && !bidWasBound(row)) {
      return {status:'uncertain',clicked:clickEvidence(row,known),note:'旧出价收据缺少同一计价口径的授权或就绪记录，只可按原键核对。'};
    }
    return terminal(action,row,known);
  };
  const limit=Math.min(q.expiresAt,request.expiresAt??q.expiresAt);
  if (!Number.isSafeInteger(limit) || (!recover && (typeof request.checkAllowed!=='function' || typeof request.onBrowserCommit!=='function'))) {
    throw new TypeError('本次动作缺少最终授权复核、截止或在途交付登记。');
  }
  const preparing=combined(request.signal,request.permissionSignal);
  const allowed=permission(request,preparing,limit);
  const inspect=()=>ledger.inspectManaged(q,request.signal);
  // Persisting the outcome must survive a cancelled preparation. It cannot
  // authorize another click, and always matches the originally bound receipt.
  let clicked=null;
  const finish=(status,data)=>ledger.finishManaged(q,{status,...(typeof clicked==='boolean' && {clicked}),...data});
  let row;
  try {row=await inspect();} catch(error) {
    return {status:'uncertain',clicked:typeof request.knownClicked==='boolean'?request.knownClicked:null,note:capNote(error.message)};
  }
  const conflict=missingDispatch(request,row);
  if (conflict) return conflict;
  const prior=settled(row,clicked??request.knownClicked);
  if (prior) return prior;
  const run=async(call,whenReady)=>{
    row=await inspect();
    const conflict=missingDispatch(request,row);
    if (conflict) return conflict;
    const prior=settled(row,clicked??request.knownClicked);
    if (prior) return prior;
    const readBack=async()=>{
      clicked=clickEvidence(row,clicked??request.knownClicked);
      const create=action.kind==='createPremium';
      const boundTerms=bidWasBound(row);
      const read=()=>{
        const readAction=action.kind==='bid'?{...action,bidTerms:boundTerms?row.before.bidTerms:undefined}:
          create && (row.duplicateDetected || row.duplicateId)?{...action,duplicateDetected:true,...(row.duplicateId && {duplicateId:row.duplicateId})}:action;
        return call('managedReadback',{action:readAction},request.signal);
      };
      let back=await read();
      if (create && (back?.duplicateDetected===true || back?.duplicateId!=null)) {
        const id=back.duplicateId;
        if (id!=null && (typeof id!=='string' || !/^\d{1,180}$/u.test(id))) throw new Error('平台判重对象编号无法核实，保留原表单。');
        if (row.duplicateId && id && id!==row.duplicateId) throw new Error('当前平台判重与原对象不一致，保留原表单。');
        if (!row.duplicateDetected && !row.duplicateId || (id && !row.duplicateId)) {
          // The first read deliberately leaves the original warning open. Only
          // after the ledger acknowledges the exact identity may another read close it.
          ({receipt:row}=await finish('uncertain',{duplicateDetected:true,...(id && {duplicateId:id}),note:capNote(back.note,'已见平台判重，等待独立盘点。')}));
          if (!(row?.duplicateDetected || row?.duplicateId) || id && row.duplicateId!==id) throw new Error('无法持久化平台判重，保留原表单。');
          if (id) back=await read();
        }
      }
      if (!back || !validObservation(action,back.observed)) throw new Error('回读缺少同一对象、同一字段的明确状态。');
      const duplicate=create && !!(row.duplicateDetected || row.duplicateId);
      if (duplicate && row.duplicateId && back.duplicateId && back.duplicateId!==row.duplicateId) throw new Error('原键的判重对象发生变化，请人工核对。');
      const reached=boundTerms && !duplicate && (!create || clicked!==false) && back.verified===true && alreadyReached(action,back.observed,back);
      const absent=create && back.absenceVerified===true && back.observed===null && back.verified===false;
      const duplicateSettled=absent && duplicate && action.before.ids.includes(row.duplicateId) && back.duplicateId===row.duplicateId;
      const canSkip=duplicateSettled || clicked===false && (create?absent:boundTerms && back.observed!==q.target && !back.deferred);
      const status=reached?'verified':canSkip?'skipped':'uncertain';
      const note=capNote(!boundTerms?'原键缺少已授权且经原页面复核的计价口径，本次只能记录回读。':
        duplicate?(duplicateSettled?'原键平台判重已核对，前后全清单无新增。':'平台已报告判重，不能把后来新增的任务计为本意图。'):
        create && clicked===false && !absent?'浏览器确认未提交，本次尚未排除其他人创建或清单变化。':
        back.note || (reached?(clicked===true?'独立刷新已核实目标值。':'原键回读已达目标，无法据此归功本次点击。'):
        status==='skipped'?'浏览器确认未点击，独立回读未见本次变更。':'原键已派发，独立回读尚未核实目标。'));
      const createdId=reached && create?back.createdId:undefined,observed=create && !reached?null:back.observed;
      const facts={...(duplicate && {duplicateDetected:true,...(row.duplicateId && {duplicateId:row.duplicateId})}),...(createdId && {createdId}),...(absent && {absenceVerified:true})};
      await finish(status,{observed,note,...facts});
      return {status:reached && clicked===false?'unchanged':status,observed,clicked,note,...facts,
        ...(status==='uncertain' && deferredReview(action,back,row,Date.now()))};
    };
    if (row?.dispatchedAt) return readBack();
    if (recover || row?.browserPermit) {
      const note='原键没有交付提交许可，恢复流程不会重新提交。';
      if (row) await finish('skipped',{note});
      return {status:'skipped',clicked:false,note};
    }
    await allowed();
    if (!row) ({receipt:row}=await ledger.prepareManaged(q,preparing));
    if (!row) throw new Error('账本未登记本次受托动作。');
    const done=settled(row,clicked??request.knownClicked);
    if (done) return done;
    if (row.dispatchedAt) return readBack();
    if (row.status!=='prepared' || row.browserPermit) throw new Error('原键并非可提交的准备态。');
    if (typeof whenReady!=='function') throw new Error('当前工作区没有受控的一次性提交通道。');
    const ticket=randomUUID();
    let committed=false,ack;
    const commit=async(send,readySignal,ready)=>{
      readySignal?.throwIfAborted();
      if (!ready || !Object.hasOwn(ready,'observed') || ready.observed!==q.expected) throw new Error('准备就绪的页面原值与本次授权不一致。');
      await allowed();
      const before=bidBefore(action,ready.before);
      const r=await ledger.reserveManaged(q,ready.observed,ticket,readySignal,before);
      if (!r?.proceed) return;
      if (r.receipt?.status!=='prepared' || r.receipt.dispatchedAt || r.receipt.browserPermit!==ticket ||
          !Number.isSafeInteger(r.expiresAt)) throw new Error('账本未返回绑定本次动作的有效预留。');
      if (before) bidBefore({...action,bidTerms:before.bidTerms},r.receipt.before);
      await allowed();
      readySignal?.throwIfAborted();
      const steady=performance.now(),now=Date.now(),deadline=Math.min(now+maxWindow,limit,r.expiresAt);
      if (now>=deadline || ledger.consumeManaged(q,ticket)!==true) throw new Error('账本最终许可已失效。');
      committed=true;
      const registered=remainingGrant(deadline,now,steady);
      if (!registered) throw new Error('账本消费完成时许可已过期。');
      ack=request.onBrowserCommit(registered.expiresAt,registered.validForMs);
      if (typeof ack!=='function') throw new Error('未能同步登记本次在途交付。');
      const granted=remainingGrant(registered.expiresAt,registered.wall,registered.steady);
      if (!granted || readySignal?.aborted || preparing?.aborted) throw new Error('发送前许可已过期或撤回。');
      send(granted.expiresAt,granted.validForMs);
    };
    const effect=await whenReady({action},commit,{operation:'managedCommit'});
    if (!committed) {
      if (effect?.clicked!==false) throw new Error('浏览器的未提交结果无法证实。');
      const note=capNote(effect?.note,'提交前页面或授权已变化。');
      const data={note,...(validObservation(action,effect.observed) && {observed:effect.observed})};
      row=await inspect();
      const ended=settled(row,clicked??request.knownClicked);
      if (ended) return ended;
      if (row?.dispatchedAt) return readBack();
      await finish('skipped',data);
      return {status:alreadyReached(action,data.observed)?'unchanged':'skipped',clicked:false,...data,...(effect.handoff && {handoff:true})};
    }
    if (typeof effect?.clicked!=='boolean') throw new Error('浏览器未返回点击结果。');
    clicked=effect.clicked;
    ack(clicked);
    ({receipt:row}=await finish('uncertain',{note:clicked?'浏览器已报告点击，等待独立回读。':'浏览器确认未点击，等待独立回读。'}));
    return readBack();
  };
  // A contender that could not acquire the lease must not retire another call's
  // prepared receipt. A crashed dispatch retains its original key and conflict lock.
  const failed=async(error,holder)=>{
    const note=capNote(error?.message??error),extra=error?.code?{code:error.code}:{};
    try {
      row=await ledger.inspectManaged(q);
      const conflict=missingDispatch(request,row);
      if (conflict) return conflict;
      const done=settled(row,clicked??request.knownClicked);
      if (done) return done;
      if (!row) return {status:holder || error?.code!=='EGO_ACCOUNT_BUSY'?'skipped':'uncertain',clicked:holder?false:null,note,...extra};
      if (!holder) return {status:'uncertain',clicked:null,note,...extra};
      const status=row.dispatchedAt?'uncertain':'skipped';
      if (row.dispatchedAt) clicked=clickEvidence(row,clicked??request.knownClicked);
      await finish(status,{note});
      return {status,clicked:row.dispatchedAt?clicked:false,note,...extra};
    } catch(cause) {
      return {status:'uncertain',clicked,note:capNote(note+' 原键账本待核：'+cause.message),...extra};
    }
  };
  try {
    return await useAccount(request,(...args)=>run(...args).catch(e=>failed(e,true)));
  } catch(error){return failed(error,false);}
}
