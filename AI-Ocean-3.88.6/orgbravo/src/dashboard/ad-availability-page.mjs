import { createHash } from 'node:crypto';
import { inventoryDay, readVerifiedInventoryPage } from './target-inventory.mjs';
import { beforePageDeadline } from '../../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import { inspectInventoryProjects, prepareInventoryProjects, turnInventoryProjectPage }
  from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import { inspectUnitAvailability, prepareUnitAvailability, turnUnitAvailabilityPage }
  from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-list.mjs';

export const availabilityListLimit = 1200;
const pageLimit=1000, recentPageMs=120_000;
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const rowsKey=rows=>fingerprint(rows.map(row=>row.id).sort());
const sortKey=view=>fingerprint(view.sortKey ?? null);
const digest=value=>typeof value==='string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
const positive=value=>Number.isSafeInteger(value) && value>0;
const controls={standard:[prepareInventoryProjects,inspectInventoryProjects,turnInventoryProjectPage],
  marketing:[prepareUnitAvailability,inspectUnitAvailability,turnUnitAvailabilityPage]};

export function validAvailabilityCursor(cursor,{accountId,statDate,edition},now=Date.now()) {
  return Boolean(cursor && cursor.accountId===accountId && cursor.statDate===statDate && cursor.edition===edition &&
    positive(cursor.at) && cursor.at<=now && inventoryDay(cursor.at)===statDate &&
    positive(cursor.page) && cursor.page>1 && positive(cursor.total) && positive(cursor.size) &&
    cursor.size<=availabilityListLimit && cursor.page<=Math.ceil(cursor.total/cursor.size) &&
    digest(cursor.sortKey) && digest(cursor.previousIdsKey));
}

function checkedRow(row,page,readAt) {
  return {id:row.id,readAt,page,name:typeof row.name==='string'?row.name.trim().slice(0,180):'',
    enabled:typeof row.enabled==='boolean'?row.enabled:null};
}

export async function readBrowserAvailabilityList(page,request,{readers=controls,budgetMs=46_000}={}) {
  const {accountId,statDate,edition}=request;
  const startedAt=Date.now(),deadline=startedAt+budgetMs;
  if (inventoryDay(startedAt)!==statDate) throw new Error('广告开关检查需要北京时间当天。');
  if (!Object.hasOwn(readers,edition)) throw new Error('未知的广告开关检查版本。');
  const scope={accountId,day:statDate};
  const expire=()=>new Error('本版广告开关检查已超时。');
  const run=fn=>beforePageDeadline(deadline,fn,expire);
  const [prepare,inspect,turn]=readers[edition];
  const observe=async ()=>{
    const view=await run(()=>inspect(page,scope,{switches:true}));
    return {...view,scopeKnown:view.scopeKnown && view.updated?.startsWith(statDate.slice(5)+' ')};
  };
  const waitPage=(number,seen)=>readVerifiedInventoryPage(observe,number,seen,deadline);
  const moveTo=async (number,prior)=>{
    await run(()=>turn(page,scope,number));
    return waitPage(number,new Set(prior.rows.map(row=>row.id)));
  };
  const sameList=(view,cursor)=>view.total===cursor.total && view.size===cursor.size && sortKey(view)===cursor.sortKey;
  const nextCursor=(view,at=Date.now())=>({accountId,statDate,edition,at,page:view.page+1,total:view.total,size:view.size,
    sortKey:sortKey(view),previousIdsKey:rowsKey(view.rows)});
  const rows=new Map();
  const saved=validAvailabilityCursor(request.cursor,request,startedAt)?request.cursor:null;
  let cursor=saved,complete=false,watchRow;
  try {
    let result,resuming=false;
    const prior=request.previousEnabled;
    if (!saved && prior?.edition===edition && typeof prior.id==='string' && /^\d{1,180}$/u.test(prior.id) &&
        positive(prior.readAt) && prior.readAt<=startedAt && inventoryDay(prior.readAt)===statDate) {
      watchRow=await refreshParkedWitness(prior).catch(()=>undefined);
    }
    if (saved) {
      const initial=await observe();
      const changed=initial.scopeKnown && !initial.busy && Number.isSafeInteger(initial.total) && !sameList(initial,saved);
      let parked=!changed && (initial.scopeKnown || initial.busy)?await waitPage(null,null):null;
      if (parked?.issue && !parked.view) return receipt();
      if (parked?.issue && parked.view.pagerKnown && sameList(parked.view,saved) &&
          parked.view.hasNext===(parked.view.page<Math.ceil(saved.total/saved.size))) {
        const view=parked.view;
        if (view.page===saved.page && !view.hasNext) {cursor=null;return receipt();}
        // A page still missing rows on the following round must not keep the
        // rest of this verified list unreachable. Its rows never become evidence.
        if (view.page===saved.page && view.hasNext) cursor=nextCursor(view);
        if (view.page===cursor.page-1 && rowsKey(view.rows)===cursor.previousIdsKey && view.hasNext) {
          result=await moveTo(cursor.page,view);
          resuming=true;
        }
      }
      if (parked && !parked.issue && sameList(parked.view,saved) && parked.view.page===saved.page) {
        // The last request may have advanced the pager while its body was loading.
        // An old or duplicate body needs a new trip through the checked previous page.
        if (startedAt-saved.at<recentPageMs && rowsKey(parked.view.rows)!==saved.previousIdsKey) {
          result=parked;
          resuming=true;
        } else {
          await run(()=>turn(page,scope,saved.page-1));
          parked=await waitPage(saved.page-1,null);
        }
      }
      if (!result && parked && !parked.issue && sameList(parked.view,saved) && parked.view.page===saved.page-1 &&
          rowsKey(parked.view.rows)===saved.previousIdsKey) {
        result=await moveTo(saved.page,parked.view);
        resuming=true;
      }
      if (result?.issue) return receipt();
      if (result && !sameList(result.view,saved)) result=null;
    }
    if (!result) {
      cursor=null;
      await run(()=>prepare(page,scope));
      result=await waitPage(null,null);
      if (!result.issue && result.view.page!==1) result=await moveTo(1,result.view);
      resuming=false;
    }
    let first,readPages=0;
    while (!result.issue) {
      const {view}=result;
      if (first && !sameList(view,first)) {cursor=null;break;}
      if (first?.updated && first.updated!==view.updated) break;
      first??={total:view.total,size:view.size,sortKey:sortKey(view),updated:view.updated};
      const allowance=availabilityListLimit-Number(Boolean(watchRow));
      if (rows.size+view.rows.length>allowance) break;
      const readAt=Date.now();
      for (const row of view.rows) {
        rows.set(row.id,checkedRow(row,view.page,readAt));
      }
      if (!view.hasNext) {
        cursor=null;
        complete=!resuming && rows.size===view.total && [...rows.values()].every(row=>row.enabled!==null);
        break;
      }
      cursor=nextCursor(view,readAt);
      const remaining=Math.min(view.size,view.total-view.page*view.size);
      if (++readPages>=pageLimit || remaining>allowance-rows.size || readAt>=deadline) break;
      await run(()=>turn(page,scope,cursor.page));
      result=await waitPage(cursor.page,rows);
    }
  } catch (error) {
    // Navigation or a slow page can time out after useful progress. Leave the
    // checked next page for the following round. An unreadable first page has no evidence.
    if (!cursor && !rows.size && !watchRow) throw error;
  }
  return receipt();

  async function refreshParkedWitness(prior) {
    const initial=await observe();
    if (!initial.scopeKnown || initial.busy || !initial.pagerKnown || !positive(initial.page) || initial.page<=1 ||
        (prior.page!==undefined && prior.page!==initial.page) || !initial.rows.some(row=>row.id===prior.id)) return;
    // Reissue the query for the parked page. Merely finding the prior object in
    // the last rendered DOM does not extend the switch receipt's lifetime.
    const before=await moveTo(initial.page-1,initial);
    if (before.issue) return;
    const latest=await moveTo(initial.page,before.view);
    if (latest.issue || !sameList(latest.view,{total:initial.total,size:initial.size,sortKey:sortKey(initial)})) return;
    const row=latest.view.rows.find(row=>row.id===prior.id && typeof row.enabled==='boolean');
    if (row) return checkedRow(row,latest.view.page,Date.now());
  }

  function receipt() {
    const readAt=Date.now();
    if (inventoryDay(readAt)!==statDate) throw new Error('广告开关检查已跨越北京时间自然日。');
    if (watchRow && !complete && !rows.has(watchRow.id)) rows.set(watchRow.id,watchRow);
    return {accountId,statDate,edition,readAt,complete,rows:[...rows.values()],cursor};
  }
}
