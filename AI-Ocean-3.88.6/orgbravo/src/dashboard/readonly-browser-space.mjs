import {readFile} from 'node:fs/promises';
import {createAgentWorkspace} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import {writeWorkspaceRecord} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {beginReadOnlyEnrollment, rememberCreatedWorkspace, retirementReceipt} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {isBlankTab, matchesLegacyListAddress} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-scope.mjs';

async function savedSpace(path, fingerprint, profileId, label) {
  let contents;
  try { contents=await readFile(path,'utf8'); }
  catch (error) { if (error.code==='ENOENT') return null; throw error; }
  try {
    const record=JSON.parse(contents);
    if (record.fingerprint===fingerprint && (record.spaceId===null || Number.isSafeInteger(record.spaceId) && record.spaceId>0) &&
        typeof record.spaceName==='string' && record.spaceName.trim() &&
        (record.profileId===null || typeof record.profileId==='string') &&
        (profileId===undefined || record.profileId===profileId)) return record;
  } catch { /* A damaged record must not trigger creation by display name. */ }
  throw Object.assign(new Error(label+'工作区绑定记录无效。'),{code:'EGO_SPACE_STATE_INVALID'});
}

async function protectWorkspaceReceipt(path, spaces, label) {
  if (!path) return;
  let proof;
  try { proof=retirementReceipt(JSON.parse(await readFile(path,'utf8'))); }
  catch (error) {
    if (error.code==='ENOENT') return;
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!proof || spaces.some(space=>space.id===proof.spaceId)) {
    throw Object.assign(new Error(label+'原工作区的回收回执待核，已保留原登记。'),{code:'EGO_SPACE_RETIREMENT_PENDING'});
  }
}

// Ego only honors profileId when creating a space. Reused handles must be
// checked against the directory before any page or tab is accessed.
export async function openReadOnlySpace(api, {spaceName:fingerprint,profileId,spaceBinding,workspaceReceiptPath}, label, acceptLegacyHandle=false) {
  const {listTaskSpaces,taskSpace}=api;
  const saved=spaceBinding && await savedSpace(spaceBinding.path,fingerprint,profileId,label);
  const all=await listTaskSpaces();
  const byName=name=>all.filter(space=>space.name===name);
  const recorded=saved?.spaceId!=null ? all.find(space=>space.id===saved.spaceId) : undefined;
  if (recorded && recorded.name!==saved.spaceName) throw new Error(label+'工作区绑定的编号已对应其他名称。');
  if (saved && !recorded && saved.spaceName!==fingerprint && byName(saved.spaceName).length) {
    throw Object.assign(new Error(label+'原绑定编号待核，现有同名空间需要人工核对。'),{code:'EGO_SPACE_REBIND_REQUIRED'});
  }
  // The old name contains the random token held by this account/profile/reader.
  // A display name can only be selected for creation or verified by saved ID.
  const entries=byName(recorded?.name ?? fingerprint);
  if (entries.length>1) throw new Error(label+'空间重名，无法确认归属。');
  const entry=entries[0];
  if (entry && entry.ownership!=='agent') throw new Error(label+'空间由用户控制。');
  const expectedProfile=profileId ?? (recorded ? saved.profileId ?? undefined : undefined);
  if (entry && expectedProfile!==undefined && entry.profileId!==expectedProfile) throw new Error(label+'空间的浏览器配置不符。');
  if (!entry && spaceBinding) {
    await protectWorkspaceReceipt(workspaceReceiptPath,all,label);
    const name=spaceBinding.names.length ? spaceBinding.names.find(candidate=>!byName(candidate).length) : fingerprint;
    if (!name) throw Object.assign(new Error(label+'名称和备用名称均已被占用。'),{code:'EGO_SPACE_NAME_CONFLICT'});
    const record={fingerprint,spaceName:name,profileId:profileId??null,spaceId:null};
    await writeWorkspaceRecord(spaceBinding.path,record);
    const {task,entry:created}=await createAgentWorkspace(api,all,name,profileId);
    if (workspaceReceiptPath) {
      const tabs = await task.tabs();
      if (tabs.length === 1) await rememberCreatedWorkspace(workspaceReceiptPath, task, created, tabs[0]);
    }
    return {task,remember:()=>writeWorkspaceRecord(spaceBinding.path,{...record,profileId:created.profileId??null,spaceId:created.id})};
  }
  const spaceName=entry?.name ?? fingerprint;
  const task=entry ? await taskSpace(entry.id) : profileId===undefined ? await taskSpace(spaceName) : await taskSpace(spaceName,{profileId});
  const current=!spaceBinding && acceptLegacyHandle && profileId===undefined && task.name!=null && task.ownership!=null
    ? [{id:task.spaceId,name:task.name,ownership:task.ownership}] : (await listTaskSpaces()).filter(space=>space.name===spaceName);
  const [bound]=current;
  const reportedProfile=bound?.profileId ?? expectedProfile;
  if (current.length!==1 || !Number.isSafeInteger(task.spaceId) || task.spaceId<=0 || bound.id!==task.spaceId ||
      bound.name!==spaceName || bound.ownership!=='agent' || (entry && entry.id!==task.spaceId) ||
      (task.name!=null && task.name!==spaceName) || (task.ownership!=null && task.ownership!=='agent') ||
      (expectedProfile!==undefined && bound.profileId!==expectedProfile) ||
      (reportedProfile!==undefined && task.profileId!=null && task.profileId!==reportedProfile)) {
    throw new Error(label+'工作区绑定或归属已变化。');
  }
  const profile=bound.profileId??null;
  const remember=spaceBinding && (!recorded || saved.profileId!==profile) ? ()=>writeWorkspaceRecord(spaceBinding.path,
    {fingerprint,spaceName,profileId:profile,spaceId:bound.id}) : undefined;
  // The durable numeric ID, random reader fingerprint and profile identify
  // the old dedicated workspace without using its display name as evidence.
  const enroll = workspaceReceiptPath && recorded && saved.profileId !== null && saved.profileId === profile ?
    ({tab, accountId, role}) => {
      const label = role === 'legacy' ? '标准版只读' : '智擎定向任务盘点';
      const token = fingerprint.split(' · ').at(-1);
      const namedProfile = spaceBinding.bindingProfileId===null ? undefined : profileId;
      const expected = [label, accountId, ...(namedProfile === undefined ? [] : [namedProfile]), token].join(' · ');
      if (fingerprint === expected && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(token)) {
        return beginReadOnlyEnrollment(api, {path: workspaceReceiptPath, task, entry: bound, tab, accountId, role});
      }
    } : undefined;
  return {task,entry,remember,enroll};
}

const dedicatedTabError = () => new Error('标准版只读空间的专用标签已变化。');

function rendererHung(error, label) {
  // The legacy reader wraps a material failure in an Error with its original cause.
  const cause=error?.cause ?? error;
  if (cause?.executionStopped===true || cause?.pageResponsive===true ||
      (cause?.code!=null && cause.code!=='EGO_PAGE_EVALUATION_TIMED_OUT')) return false;
  if (cause?.code==='EGO_PAGE_EVALUATION_TIMED_OUT' && cause.executionStopped===false && cause.pageResponsive===false) return true;
  const message=cause?.message;
  return typeof message==='string' && message.startsWith(`page.evaluate on Page ${label} timed out after `) &&
    message.includes('and the Page is still unresponsive, even after Page.stopLoading, so its renderer is probably hung.') &&
    message.includes('Execution could not be confirmed stopped;');
}

async function sameLegacyTab(api, task, entry, tab, accountId) {
  const matches=(await api.listTaskSpaces()).filter(space=>space.id===entry.id || space.name===entry.name);
  const [current]=matches;
  if (matches.length!==1 || current.id!==entry.id || current.name!==entry.name ||
      current.ownership!=='agent' || current.profileId!==entry.profileId) throw dedicatedTabError();
  const tabs=await task.tabs();
  const [live]=tabs;
  if (tabs.length!==1 || live.openedBy!=='agent' || live.label!==tab.label || live.targetId!==tab.targetId ||
      !matchesLegacyListAddress(live.url,accountId)) throw dedicatedTabError();
  return live;
}

// Runs inside ego-browser's nodejs runtime. Scheduled reads leave this private
// space in agent ownership between rounds and never claim a human-owned page.
export async function readLegacySpace(api, request, readRound) {
  const {accountId,timeZone}=request;
  const {task,entry,remember,enroll}=await openReadOnlySpace(api,request,'标准版只读',true);
  const tabs=await task.tabs();
  const [tab]=tabs;
  if (tabs.length!==1 || tab.openedBy!=='agent' || tab.label!=='p1') throw dedicatedTabError();
  const blank=isBlankTab(tab.url);
  if (!entry && !blank) throw new Error('新建的标准版空间不是空白页。');
  // readLegacyRound independently verifies the live tab URL, account, day and
  // list scope before reading, including when the saved tab changed between calls.
  if (!blank && !matchesLegacyListAddress(tab.url,accountId)) throw new Error('标准版工作区未显示本户旧版列表。');
  await remember?.();
  const enrollAfterRead = await enroll?.({tab, accountId, role: 'legacy'});
  const options={accountId,timeZone,
    ...(request.includePayments===false && {includePayments:false}),
    ...(request.includeMaterialPayments!==undefined && {includeMaterialPayments:request.includeMaterialPayments}),
    ...(request.allowApproximateMaterials===true && {allowApproximateMaterials:true}),
    ...(request.positiveSpendOnly===true && {positiveSpendOnly:true}),
    ...(request.fullData===true && {fullData:true,includeAllMaterials:true,includeFunnel:request.includeFunnel!==false})};
  const page=task.page(tab.label);
  let result;
  try { result = await readRound(page,options); }
  catch (error) {
    if (!entry || request.fullData!==true || request.positiveSpendOnly!==true ||
        !rendererHung(error,tab.label) || typeof tab.targetId!=='string' || !tab.targetId) throw error;
    const live=await sameLegacyTab(api,task,entry,tab,accountId);
    await page.goto(live.url,{timeout:20_000});
    await sameLegacyTab(api,task,entry,tab,accountId);
    // The normal reader verifies a fresh account, day and list before publication.
    result = await readRound(page,options);
  }
  if (result?.accountId === accountId && result.edition === '旧版' && result.fullData === true &&
      result.spendFilterMinFen === 10 && Array.isArray(result.units) && result.units.length === result.totalCount) {
    await enrollAfterRead?.();
  }
  return result;
}
