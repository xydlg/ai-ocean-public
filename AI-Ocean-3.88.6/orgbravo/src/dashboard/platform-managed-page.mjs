// Executed in ego-browser's Node process. Browser state used for submission never
// crosses into another invocation; recovery can only request an independent read.
import {alreadyReached,bidBefore,capNote,managedValues,validObservation} from './platform-managed-scope.mjs';

export async function managedPageAdapter(kind) {
  switch (kind) {
    case 'budget': case 'bid': return (await import('./amount-actions.mjs')).amountPageAdapter;
    case 'materialSwitch': return (await import('./material-actions.mjs')).materialPageAdapter;
    case 'premiumSwitch': case 'premiumRate': return (await import('./premium-actions.mjs')).premiumPageAdapter;
    case 'createPremium': return (await import('./create-premium-page.mjs')).createPremiumPageAdapter;
    default: throw new TypeError('此动作没有已登记的页面适配器。');
  }
}
function previewForResult(preview) {
  if (preview==null) return {};
  const json=JSON.stringify(preview,(k,v)=>/selector|socket|permit|token|^state$|^grant$/iu.test(k)?undefined:v);
  if (!json || Buffer.byteLength(json)>64*1024) throw new Error('平台草稿回显超过容量限制。');
  const safe=JSON.parse(json);
  if (!safe || typeof safe!=='object' || Array.isArray(safe)) throw new Error('页面草稿回显格式无法确认。');
  return safe;
}
async function clean(adapter,page,action,prepared) {
  try {
    const result=await adapter.cancelDraft(page,action,prepared);
    return result?.cleaned===true?{cleaned:true}:{cleaned:false,note:capNote(result?.note,'无法核实弹层归属，请人工核对现场。')};
  } catch(error) {
    return {cleaned:false,note:capNote(error.message,'无法安全清理本次编辑，请人工核对现场。')};
  }
}
const pageClock = ()=>({origin:performance.timeOrigin,start:performance.now()});
const timingOkay = (clk,grant,maxWindow)=>{
  if (!grant || !Number.isSafeInteger(grant.expiresAt) || !Number.isSafeInteger(grant.validForMs) ||
      grant.validForMs<1 || grant.validForMs>maxWindow || Date.now()>=grant.expiresAt) return false;
  return !!clk && Number.isFinite(clk.origin) && Number.isFinite(clk.start);
};

export async function managedPageOperation(page,operation,action,adapter,askPermit,maxWindow=8000) {
  if (operation==='managedReadback') {
    const back=await adapter.readBack(page,action);
    if (!back || !validObservation(action,back.observed)) throw new Error(capNote(back?.note,'独立回读未取得同一对象的明确字段值。'));
    return {observed:back.observed,verified:alreadyReached(action,back.observed,back),
      ...(action.kind==='budget' && back.verified===false && back.deferred==='nextBeijingDay' && {deferred:'nextBeijingDay'}),
      ...(action.kind==='createPremium' && back.verified===true && alreadyReached(action,back.observed,back) && {createdId:back.createdId}),
      ...(action.kind==='createPremium' && (back.duplicateDetected===true || back.duplicateId!=null) &&
        {duplicateDetected:true,...(typeof back.duplicateId==='string' && /^\d{1,180}$/u.test(back.duplicateId) && {duplicateId:back.duplicateId})}),
      ...(action.kind==='createPremium' && back.absenceVerified===true && back.verified===false && back.observed===null && {absenceVerified:true}),
      note:capNote(back.note)};
  }
  const draft=operation==='managedDraft';
  if (!draft && operation!=='managedCommit') throw new Error('未知的托管页面操作。');
  const current=await adapter.readCurrent(page,action);
  const [expected]=managedValues(action);
  if (!current || !Object.hasOwn(current,'observed') || current.observed!==expected || current.verified===false) {
    const note=capNote(current?.note,'本户对象的当前值与原提案不符，已保留现场。');
    return {status:'skipped',submitted:false,clicked:false,
      ...(current && current.verified!==false && validObservation(action,current.observed) && {observed:current.observed}),note};
  }
  let prepared;
  try { prepared=await adapter.prepareDraft(page,action,{mode:draft?'draft':'commit',current}); }
  catch(error) {
    // The adapter could have opened an editor without returning its identity.
    // Never cancel an unknown modal by selector on error.
    return {status:'handoff',submitted:false,clicked:false,handoff:true,note:capNote(error.message,'试填未完成，请核对编辑现场。')};
  }
  let possibleClick=false;
  try {
    if (draft || prepared?.ready!==true || prepared.observed!==expected) {
      const preview=previewForResult(prepared?.preview);
      const cleanup=await clean(adapter,page,action,prepared);
      const status=cleanup.cleaned?(draft?'draft':'skipped'):'handoff';
      return {status,submitted:false,clicked:false,preview,cleanup,handoff:!cleanup.cleaned,
        note:capNote(cleanup.note??prepared?.note??preview.validationMessage??(draft?'草稿已核对，未提交。':'草稿未就绪，未申请许可。'))};
    }
    const clk=await page.evaluate(pageClock);
    if (!Number.isFinite(clk?.origin) || !Number.isFinite(clk.start)) throw new Error('无法核实准备提交页面的计时起点。');
    const start=performance.now();
    const before=action.kind==='bid'?bidBefore(action,prepared.before):undefined;
    const grant=await askPermit({observed:prepared.observed,...(before && {before})});
    const elapsed=performance.now()-start;
    if (!timingOkay(clk,grant,maxWindow) || elapsed<0 || elapsed>=grant.validForMs) {
      const cleanup=await clean(adapter,page,action,prepared);
      return {clicked:false,handoff:!cleanup.cleaned,note:cleanup.note??'一次性许可已失效，未点击。'};
    }
    // Each trusted adapter repeats both clocks and DOM identity in the very same
    // evaluate() turn as the sole click. An exception from this point can mean a click.
    possibleClick=true;
    const effect=await adapter.commitOnce(page,action,prepared,{expiresAt:grant.expiresAt,validForMs:grant.validForMs,pageClock:clk});
    if (typeof effect?.clicked!=='boolean') throw new Error('平台返回的提交结果不明，请按原键回读。');
    if (effect.clicked) return {clicked:true};
    possibleClick=false;
    const cleanup=await clean(adapter,page,action,prepared);
    return {clicked:false,handoff:!cleanup.cleaned,note:capNote(cleanup.note??effect.note,'最后核对时页面已变化，未点击。')};
  } catch(error) {
    if (possibleClick) throw error;
    const cleanup=await clean(adapter,page,action,prepared);
    return {status:cleanup.cleaned?'skipped':'handoff',submitted:false,clicked:false,handoff:!cleanup.cleaned,note:capNote(cleanup.note??error.message)};
  }
}
