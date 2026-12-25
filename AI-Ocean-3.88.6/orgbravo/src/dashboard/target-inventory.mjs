import {openReadOnlySpace} from './readonly-browser-space.mjs';
import {blankWorkspaceTab} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {rate as checkedRate} from './managed-action-policy.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {validProjectQuery,projectListPath} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {beforePageDeadline} from '../../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import {inspectInventoryProjects, inventoryLoginMessage, inventoryLoginTransfer, prepareInventoryProjects, turnInventoryProjectPage}
  from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {closePreviousTargetDrawer, inspectTargetTasks, leaveTargetTasks, openTargetTasks, priceStatus, taskPageBusyBeforeTurn, turnTargetTaskPage}
  from '../../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';

const controls = {inspectInventoryProjects, prepareInventoryProjects, turnInventoryProjectPage,
  inspectTargetTasks, leaveTargetTasks, openTargetTasks, turnTargetTaskPage,
  // A count-only account need not reopen drawers with no task editor at all.
  // This hint grants no access. The detail adapter proves the exact row again.
  hasTaskEditor:page=>page.evaluate(()=>[...document.querySelectorAll('.adjustTask .oc-promotion-operation-action-item')]
    .some(el=>el.textContent.trim()==='编辑')),
  async readPremiumTaskDetail(...args) {
    const {readPremiumTaskDetail}=await import('../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs');
    return readPremiumTaskDetail(...args);
  }};
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export const inventoryDay = at => calendar.format(at);

const numericId = value => typeof value === 'string' && /^\d{1,180}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const projectLimit = 5000, taskLimit = 20000, pageLimit = 1000;
const detailLimit=32, detailMs=35_000;
const settleTaskMs=2000;
const blankList = () => ({total:null,pageSize:null,pagesRead:0,complete:false,issue:null});
const snapshotPath = '标准投放 → 通投 → 项目调控 → 定向溢价';

function reason(error, fallback) {
  const line = String(error?.message ?? '').split('\n')[0];
  return /[\p{Script=Han}]/u.test(line) && !/https?:\/\/|file:\/\/|token|cookie|bearer/iu.test(line)
    ? line.slice(0,240) : fallback;
}

function pageIssue(view, seen) {
  if (!view.pagerKnown || !count(view.total)) return '未核实本表的分页和记录总数。';
  if (!positive(view.page) || (view.total > 0 && !positive(view.size))) return '未核实本表的页码和每页条数。';
  const pages = view.total === 0 ? 1 : Math.ceil(view.total / view.size);
  const remaining = view.total === 0 ? 0 : Math.min(view.size, view.total - (view.page - 1) * view.size);
  if (view.page > pages || view.hasNext !== (view.page < pages) || view.rows.length !== remaining) {
    return '当前页明细、下一页状态与分页总数不符。';
  }
  if (view.total === 0 && !view.empty) return '未看到本表明确的零记录状态。';
  const ids = view.rows.map(row => row?.id);
  if (!ids.every(numericId) || new Set(ids).size !== ids.length || ids.some(id => seen?.has(id))) {
    return '当前页明细缺少完整 ID，或同页、跨页 ID 重复。';
  }
  return null;
}

const pageSignature = view => JSON.stringify([view.page,view.total,view.size,view.hasNext,view.empty,view.pagerKnown,
  view.sortKey,view.updated,view.rows], (key,value) => key==='spendFen' ? undefined : value);

// Active page numbers may update before the table body. Only retain stable rows
// from the verified scope, even when the pager cannot establish completeness.
async function stableView(inspect, wantedPage, seen, deadline) {
  const until = Math.min(Date.now() + 8000, deadline);
  let last, since = 0, candidate, switches, issue = '列表范围或明细尚未就绪。';
  while (Date.now() < until) {
    const view = await beforePageDeadline(until,inspect,() => new Error('页面读取超时。'));
    const now = Date.now();
    if (view?.blocked) return {issue:view.reason || '本户或父项目的归属、权限未核实。'};
    if (!view?.scopeKnown || view.busy || !Array.isArray(view.rows) ||
        (wantedPage && positive(view.page) && view.page !== wantedPage)) {
      issue = view?.reason || '未核实当前列表的归属、日期、筛选或目标页码。';
      last = candidate = undefined;
    } else {
      const signature = pageSignature(view);
      if (signature !== last) {
        last = signature;
        since = now;
        candidate = undefined;
        switches = view.switches;
      } else {
        if (switches) for (const [id, enabled] of switches) {
          if (view.switches?.get(id) !== enabled) switches.set(id,null);
        }
        if (now - since >= (view.total === 0 ? 600 : 100)) {
          issue = pageIssue(view,seen);
          candidate = switches ? {...view,switches} : view;
          if (!issue) return {view:candidate};
        }
      }
    }
    await delay(Math.max(0,Math.min(120,until-Date.now())));
  }
  return {view:candidate,issue};
}

export {stableView as readVerifiedInventoryPage};

async function settleTaskPage(inspect, number, deadline, checkPage) {
  const result = await stableView(async () => {
    const view = await inspect();
    if (!view?.busy || view.blocked || (positive(view.page) && view.page !== number)) checkPage(view);
    return view;
  }, number, null, Math.min(deadline,Date.now()+settleTaskMs));
  if (result.issue) throw new Error(result.issue);
  return result.view;
}

async function turnTaskPage(turn, inspect, number, previous, deadline) {
  try { await turn(number); }
  catch (error) {
    if (error?.code !== taskPageBusyBeforeTurn) throw error;
    const original = pageSignature(previous);
    const ready = await settleTaskPage(inspect, previous.page, deadline, view => {
      if (!view?.scopeKnown || view.blocked || pageSignature(view) !== original) {
        throw new Error(view?.reason || '翻页前任务清单或原页归属已变化。');
      }
    });
    await turn(number, ready);
  }
}

function nameOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0,180) : null;
}

function checkScope(row,accountId) {
  if ((row.accountId!==undefined && row.accountId!==accountId) || (row.advertiserId!==undefined && row.advertiserId!==accountId) ||
      (row.edition!==undefined && row.edition!=='zhiqing') || (row.source!==undefined && row.source!=='oceanengine-browser') ||
      (row.timeZone!==undefined && row.timeZone!=='Asia/Shanghai') || row.planId!==undefined) {
    throw new Error('盘点对象与本户智擎浏览器范围不符。');
  }
}

function taskRow(row, page, projectId,accountId,statDate) {
  checkScope(row,accountId);
  if ((row.projectId != null && row.projectId !== projectId) || row.materialId!=null ||
      (row.taskId!=null && row.taskId!==row.id)) throw new Error('任务行归属与已核实的父项目不符。');
  return {id:row.id,projectId,page,name:nameOf(row.name),status:nameOf(row.status),
    enabled:typeof row.enabled==='boolean'?row.enabled:null,
    ...(statDate && (row.statDate===undefined || row.statDate===statDate) && count(row.spendFen) && {spendFen:row.spendFen})};
}

// Only these fields may leave the browser. Failure to identify a setting is
// independent of the verified existence of a task, including a disabled one.
function taskPricing(value,accountId,task,requireIdentity) {
  if (!value || Object.hasOwn(value,'materialId') || !positive(value.parentBidFen) || !positive(value.taskBidFen) ||
      !task.name || !task.status || typeof task.enabled!=='boolean' || (value.page!=null && value.page!==task.page)) return null;
  const identity={accountId,projectId:task.projectId,taskId:task.id,name:task.name,status:task.status,enabled:task.enabled};
  if (Object.entries(identity).some(([k,v])=>(requireIdentity || Object.hasOwn(value,k)) && value[k]!==v)) return null;
  const {pricingMode,rate,parentBidFen,taskBidFen}=value;
  if (pricingMode==='percent') {
    try {checkedRate(rate);} catch {return null;}
    // Confirm the displayed cent amount independently at the receipt boundary.
    // Never manufacture a missing task price from the percentage.
    const [whole,fraction='']=rate.split('.'),scale=100n*10n**BigInt(fraction.length);
    const exact=BigInt(parentBidFen)*(scale+BigInt(whole+fraction));
    if ((exact+scale/2n)/scale!==BigInt(taskBidFen)) return null;
  } else if (pricingMode!=='absolute' || rate!==null) return null;
  return {pricingMode,rate,parentBidFen,taskBidFen};
}

function taskBudget(budget) {
  if ((budget?.mode==='unlimited' && budget.amountFen===null) ||
      (budget?.mode==='limited' && positive(budget.amountFen))) return {mode:budget.mode,amountFen:budget.amountFen};
  return null;
}

function taskSettings(value,accountId,task,requireIdentity) {
  const pricing=taskPricing(value,accountId,task,requireIdentity);
  if (!pricing) return null;
  const {audience,budget}=value;
  const dimensions=['regions','genders','ages'];
  if (!audience || Object.keys(audience).some(key=>!dimensions.includes(key))) return null;
  const selected={};
  let size=0;
  for (const key of dimensions) {
    const labels=audience[key];
    if (!Array.isArray(labels) || labels.length>256 || new Set(labels).size!==labels.length) return null;
    for (const label of labels) {
      if (typeof label!=='string' || !label || label.length>180 || label.trim()!==label) return null;
      size+=label.length;
    }
    selected[key]=[...labels].sort();
  }
  if (!size || size>4096) return null;
  const verifiedBudget=taskBudget(budget);
  if (budget!==undefined && !verifiedBudget) return null;
  return {...pricing,audience:selected,...(verifiedBudget && {budget:verifiedBudget})};
}

function checkDetailPage(view,project,number,rows) {
  if (!view?.scopeKnown || view.busy || view.blocked || !Array.isArray(view.rows) || pageIssue(view) ||
      view.page!==number || view.total!==project.targetTaskEvidence.total ||
      view.size!==project.targetTaskEvidence.pageSize || view.rows.length!==rows.length ||
      view.rows.some((r,i)=>r.id!==rows[i].id || (r.projectId!=null && r.projectId!==project.id))) {
    throw new Error('补读时任务清单发生变化。');
  }
}

const matchesRow=(a,b,pricingOnly)=>a.name===b.name && a.enabled===b.enabled &&
  (a.status===b.status || (pricingOnly && priceStatus(a.status)===priceStatus(b.status)));

function changedTask(row,view) {
  const labels=[['name','任务名称'],['status','任务状态'],['enabled','任务开关']];
  return labels.filter(([key])=>row[key]!==view[key]).map(([key,label])=>{
    const shown=v=>typeof v==='boolean'?(v?'开':'关'):String(v??'未显示').replace(/\s+/gu,' ').slice(0,72);
    return label+'由「'+shown(row[key])+'」变为「'+shown(view[key])+'」';
  }).join('，')+'。';
}

function projectRow(row, page, accountId) {
  checkScope(row,accountId);
  return {id:row.id,page,name:nameOf(row.name),targetTasks:[],targetTaskEvidence:blankList()};
}

// A platform total is corroboration only. Every counted object has its own ID
// on a verified page, including when page or execution limits interrupt the scan.
async function scanList({inspect,turn,limit,makeRow,deadline,onPage}) {
  const evidence = blankList(), records = new Map();
  let first;
  try {
    let result = await stableView(inspect,null,null,deadline);
    if (!result.issue && result.view.page > 1) {
      const departed = new Set(result.view.rows.map(row => row.id));
      await turn(1,result.view);
      result = await stableView(inspect,1,departed,deadline);
    }
    for (;;) {
      const {view,issue} = result;
      if (!view) throw new Error(issue);
      if (first && (view.total !== first.total || view.size !== first.size ||
          view.sortKey !== first.sortKey || view.updated !== first.updated)) {
        throw new Error('翻页期间记录总数、每页条数、排序或更新时间发生变化。');
      }
      if (!first) {
        first = view;
        evidence.total = view.pagerKnown && count(view.total) ? view.total : null;
        evidence.pageSize = view.pagerKnown && positive(view.size) ? view.size : null;
        evidence.platformUpdated = view.updated ?? null;
      }
      for (const row of view.rows) {
        if (!numericId(row?.id) || records.has(row.id)) continue;
        if (records.size >= limit) throw new Error('本次读取的对象数已达到上限，剩余对象待核。');
        records.set(row.id,makeRow(row,positive(view.page)?view.page:null,view));
      }
      if (issue) throw new Error(issue);
      if (onPage && view.rows.length) await onPage(view.page);
      evidence.pagesRead++;
      if (!view.hasNext) {
        if (records.size !== evidence.total) throw new Error('去重明细数与列表总数不符。');
        evidence.complete = true;
        break;
      }
      if (evidence.pagesRead >= pageLimit || records.size >= limit) throw new Error('本次盘点达到分页或对象数上限。');
      await turn(view.page+1,view);
      result = await stableView(inspect,view.page+1,records,deadline);
    }
  } catch (error) {
    evidence.issue = reason(error,'列表读取中断，剩余对象待核。');
  }
  return {evidence,rows:[...records.values()]};
}

// Keep nearby reads on the same tasks. Rotate larger lists each evidence
// window, shifting the next pass by one if a slow page consumed the budget.
function detailBatches(raw,pages,readPartialDetails,afterId) {
  if (!pages.size || !raw.projectEvidence.complete ||
      (!readPartialDetails && raw.projects.some(p=>!p.targetTaskEvidence.complete))) return [];
  const ids=new Set(),duplicates=new Set(),candidates=[];
  for (const project of raw.projects) for (const task of project.targetTasks) {
    if (ids.has(task.id)) duplicates.add(task.id);
    ids.add(task.id);
  }
  if (duplicates.size && !readPartialDetails) return [];
  for (const project of raw.projects) {
    if (!project.targetTaskEvidence.complete || project.targetTasks.some(task=>duplicates.has(task.id))) continue;
    for (const task of project.targetTasks) if (pages.get(project.id)?.has(task.page) &&
        task.name && task.status && typeof task.enabled==='boolean') {
      candidates.push({project,task});
    }
  }
  const size=candidates.length,windows=Math.ceil(size/detailLimit),round=Math.floor(raw.startedAt/evidenceLifetimeMs);
  const start=readPartialDetails ? (candidates.findIndex(({task})=>task.id===afterId)+1)%Math.max(size,1) :
    windows>1 ? (round%windows*detailLimit+Math.floor(round/windows))%size : 0;
  const batches=[];
  let group;
  const take=readPartialDetails?size:Math.min(size,detailLimit);
  for (let i=0;i<take;i++) {
    const index=(start+i)%size,{project,task}=candidates[index];
    if (!index || group?.project!==project) {
      group={project,selected:new Set()};
      batches.push(group);
    }
    group.selected.add(task.id);
    group.lastPage=task.page;
  }
  return batches;
}

// All counts are finished before any editor is opened. Never turn a failed
// detail read into a zero, and never attach settings to a row that moved.
async function collectDetails(page,scope,raw,ops,pages,locate,run,deadline,readPartialDetails,cursor) {
  for (const {project,selected,lastPage} of detailBatches(raw,pages,readPartialDetails,cursor.afterId)) {
    if (Date.now()+5000>=deadline) return;
    const target={...scope,projectId:project.id};
    const byPage=new Map();
    for (const row of project.targetTasks) {
      if (!byPage.has(row.page)) byPage.set(row.page,[]);
      byPage.get(row.page).push(row);
    }
    const inspect=()=>run(()=>ops.inspectTargetTasks(page,target));
    const turn=(number,previous)=>run(()=>ops.turnTargetTaskPage(page,target,number,previous));
    await locate(project,true);
    try {
      await run(()=>ops.openTargetTasks(page,target));
      let result=await stableView(inspect,null,null,deadline);
      for (const [number,rows] of byPage) {
        if (number>lastPage) break;
        if (Date.now()+5000>=deadline) return;
        if (!result.issue && result.view.page!==number) {
          const departed=new Set(result.view.rows.map(row=>row.id));
          await turnTaskPage(turn,inspect,number,result.view,deadline);
          result=await stableView(inspect,number,departed,deadline);
        }
        if (result.issue) throw new Error(result.issue);
        checkDetailPage(result.view,project,number,rows);
        const prices=new Map();
        let opened=false;
        for (const [i,row] of rows.entries()) {
          if (!selected.has(row.id)) continue;
          if (Date.now()+5000>=deadline) break;
          if (!matchesRow(result.view.rows[i],row,readPartialDetails)) {
            if (readPartialDetails) row.detailIssue=changedTask(row,result.view.rows[i]);
            continue;
          }
          opened=true;
          if (cursor.save) await cursor.save(row.id);
          try {
            const value=await run(()=>ops.readPremiumTaskDetail(page,target,{...row},{
              deadline:readPartialDetails?Math.min(deadline-1500,Date.now()+12_000):deadline-1500,pricingOnly:readPartialDetails}));
            const settings=taskSettings(value,scope.accountId,row,true);
            const pricing=readPartialDetails && taskPricing(value,scope.accountId,row,true);
            if (pricing) {
              const budget=taskBudget(value.budget);
              prices.set(row,{accountId:scope.accountId,projectId:row.projectId,taskId:row.id,
                name:row.name,status:row.status,enabled:row.enabled,...pricing,...(budget && {budget})});
            }
            if (settings) {
              const {projectId,id:taskId,name,status,enabled}=row;
              row.detail={accountId:scope.accountId,projectId,taskId,name,status,enabled,...settings};
            } else if (readPartialDetails && !pricing) row.detailIssue='任务身份、溢价或出价回执未通过核验。';
          } catch (error) {
            // Do not copy page exceptions into receipts. The adapter only
            // closes its own form and rechecks scope before each new read.
            row.detail=null;
            if (readPartialDetails) row.detailIssue=reason(error,'未能打开并核实本任务的溢价详情。');
          }
        }
        if (opened) {
          // Another task on the page can change while this form is open.
          let after;
          try {
            after=await inspect();
            if (readPartialDetails && after?.busy && !after.blocked) {
              after=await settleTaskPage(inspect,number,deadline,view=>{
                checkDetailPage(view,project,number,rows);
                if (view.sortKey!==result.view.sortKey || view.updated!==result.view.updated) {
                  throw new Error('补读时任务排序或更新时间已变化。');
                }
              });
            }
            checkDetailPage(after,project,number,rows);
          } catch (error) {
            if (readPartialDetails) for (const row of rows) {
              if (selected.has(row.id)) row.detailIssue=reason(error,'未能复核本任务所在页的清单和归属。');
            }
            throw error;
          }
          rows.forEach((row,i)=>{
            if (!matchesRow(after.rows[i],row,readPartialDetails)) {
              row.detail=null; delete row.pricing;
              if (readPartialDetails) row.detailIssue=changedTask(row,after.rows[i]);
            } else if (prices.has(row)) row.pricing=prices.get(row);
          });
        }
      }
    } finally {
      await run(()=>ops.leaveTargetTasks(page,target));
    }
  }
}

// Run inside the account's inventory tab. List projects before entering any
// drawer so one inaccessible task table does not erase a verified project count.
export async function readTargetInventory(page, {accountId,statDate,readPartialDetails=false,openingOnly=false}, ops=controls) {
  const startedAt = Date.now();
  let deadline = startedAt+120_000;
  if (!numericId(accountId) || statDate !== inventoryDay(startedAt)) throw new Error('盘点户号或北京时间统计日无效。');
  const scope = {accountId,day:statDate};
  const raw = {accountId,statDate,startedAt,readAt:startedAt,projectEvidence:blankList(),projects:[],issue:null};
  const expire = () => new Error('本轮盘点已到时限，剩余项目及任务待核。');
  const run = fn => {
    if (inventoryDay(Date.now()) !== statDate) throw new Error('盘点跨越北京时间统计日，请按新日期重读。');
    return beforePageDeadline(deadline,fn,expire);
  };
  const projectsView = async () => {
    const view = await run(() => ops.inspectInventoryProjects(page,scope,{switches:true}));
    if (!view?.scopeKnown || !Array.isArray(view.rows)) return view;
    const switchReadAt = Date.now(), switches = new Map();
    // Pagination is verified by stable project rows. A moving switch only
    // affects that project's state evidence.
    const rows = view.rows.map(row=>{
      const {enabled,...identity} = row ?? {};
      switches.set(identity.id,typeof enabled==='boolean'?enabled:null);
      return identity;
    });
    return {...view,rows,switches,switchReadAt};
  };
  const turnProjects = n => run(() => ops.turnInventoryProjectPage(page,scope,n));
  try {
    await run(() => ops.prepareInventoryProjects(page,scope));
    const switches = new Map();
    const list = await scanList({inspect:projectsView,turn:turnProjects,limit:projectLimit,
      makeRow:(row,n,view)=>{
        switches.set(row.id,{id:row.id,enabled:view.switches.get(row.id),readAt:view.switchReadAt});
        return projectRow(row,n,accountId);
      },deadline});
    raw.projectEvidence = list.evidence;
    raw.projects = list.rows;
    if (list.evidence.complete) raw.projectSwitches = {listReadAt:Date.now(),rows:[...switches.values()]};
    if (openingOnly) {
      raw.readAt = Date.now();
      if (inventoryDay(raw.readAt) !== statDate) throw new Error('开播前盘点跨越统计日');
      return raw;
    }
    const pageIds = new Map();
    for (const row of raw.projects) {
      if (!pageIds.has(row.page)) pageIds.set(row.page,[]);
      pageIds.get(row.page).push(row.id);
    }

    async function locate(project,detailOnly=false) {
      let current = await stableView(projectsView,null,null,deadline);
      while (current.view) {
        const view = current.view;
        const ids = view.rows.map(row => row?.id);
        if (raw.projectEvidence.complete && (current.issue || view.total !== raw.projectEvidence.total ||
            view.size !== raw.projectEvidence.pageSize || JSON.stringify(ids) !== JSON.stringify(pageIds.get(view.page)))) {
          const issue='复核项目行时，无筛选项目清单或分页已变化。';
          delete raw.projectSwitches;
          if (!detailOnly) Object.assign(raw.projectEvidence,{complete:false,issue});
          throw new Error(issue);
        }
        // Revisiting a rendered page can disprove its earlier switch state.
        // It does not make an unchanged switch a fresh observation.
        if (raw.projectSwitches) for (const [id, enabled] of view.switches) {
          const prior = switches.get(id);
          if (prior && view.switchReadAt >= prior.readAt && prior.enabled !== enabled) prior.enabled = null;
        }
        if (ids.filter(id => id === project.id).length === 1) return;
        if (current.issue || project.page == null || view.page === project.page) break;
        const dest = view.page > project.page ? 1 : view.page+1;
        if (dest > 1 && !view.hasNext) break;
        await turnProjects(dest);
        current = await stableView(projectsView,dest,new Set(ids),deadline);
      }
      delete raw.projectSwitches;
      throw new Error(current.issue || '无法在已核实的项目页唯一定位原项目。');
    }

    let tasksRead = 0;
    const detailPages=new Map();
    for (const project of raw.projects) {
      const target = {...scope,projectId:project.id};
      await locate(project);
      try {
        await run(() => ops.openTargetTasks(page,target));
        const inspect=() => run(() => ops.inspectTargetTasks(page,target));
        const turn=(number,previous) => run(() => ops.turnTargetTaskPage(page,target,number,previous));
        const tasks = await scanList({
          inspect,
          turn:(number,previous) => turnTaskPage(turn,inspect,number,previous,deadline),
          limit:taskLimit-tasksRead,makeRow:(row,pageNo) => taskRow(row,pageNo,project.id,accountId,statDate),deadline,
          onPage:async number=>{
            if (!ops.readPremiumTaskDetail) return;
            if (!readPartialDetails && ops.hasTaskEditor && !await run(()=>ops.hasTaskEditor(page,target)).catch(()=>false)) return;
            if (!detailPages.has(project.id)) detailPages.set(project.id,new Set());
            detailPages.get(project.id).add(number);
          },
        });
        project.targetTasks = tasks.rows;
        if (ops.readPremiumTaskDetail) for (const task of tasks.rows) {
          task.detail=null;
          if (readPartialDetails && tasks.evidence.complete && !detailPages.get(project.id)?.has(task.page)) {
            task.detailIssue='本任务所在页未显示可核实的详情入口。';
          }
        }
        project.targetTaskEvidence = tasks.evidence;
        tasksRead += tasks.rows.length;
      } catch (error) {
        project.targetTaskEvidence.issue = reason(error,'未能打开并核实本项目的定向溢价任务。');
      }
      // The drawer helper also accepts an already-verified bare project list.
      // If the account, ownership or editor changed, keep the current page.
      await run(() => ops.leaveTargetTasks(page,target));
    }
    if (!readPartialDetails) deadline=Math.min(deadline,Date.now()+detailMs);
    // The private tab persists between CLI invocations. This hint affects only the
    // order of verified candidates, including after a slow task used up the budget.
    const cursorKey='ai-ocean.inventory.price-cursor.'+accountId+'.'+statDate;
    const cursor={afterId:null};
    if (readPartialDetails && typeof page?.evaluate==='function') {
      cursor.afterId=await run(()=>page.evaluate(k=>sessionStorage.getItem(k),cursorKey)).catch(()=>null);
      cursor.save=id=>run(()=>page.evaluate(([key,value])=>sessionStorage.setItem(key,value),[cursorKey,id])).catch(()=>{});
    }
    try {
      await collectDetails(page,scope,raw,ops,detailPages,locate,run,deadline,readPartialDetails===true,cursor);
    } catch {
      raw.detailScopeIssue='补读时无法再次核实原清单或页面归属，本轮详情不能用于调控。';
    }
    if (readPartialDetails) {
      if (Date.now()+5000>=deadline) for (const project of raw.projects) for (const task of project.targetTasks) {
        if (!task.detail && !task.pricing && !task.detailIssue) task.detailIssue='本轮盘点时限已到，下轮从上次核实的任务之后继续。';
      }
    }
  } catch (error) {
    raw.issue = reason(error,'本户盘点中断，未核实的列表待核。');
  }
  raw.readAt = Date.now();
  if (inventoryDay(raw.readAt) !== statDate) throw new Error('盘点跨越北京时间统计日，请按新日期重读。');
  return raw;
}

export async function readTargetInventoryOnRoomPage(page, request, {verifyPage,roomReadSpaceId,prepareProjects}={}) {
  let openedProject,inFlight;
  const track = async work=>{
    const running=work();
    inFlight=running;
    try { return await running; }
    finally { if (inFlight===running) inFlight=undefined; }
  };
  const ops={...controls,
    readPremiumTaskDetail:(page,scope,task,options)=>track(()=>controls.readPremiumTaskDetail(page,scope,task,{...options,roomReadSpaceId})),
    prepareInventoryProjects:prepareProjects??((page,scope)=>prepareInventoryProjects(page,scope,undefined,{useLoadedList:true})),
    openTargetTasks:(page,scope)=>track(()=>openTargetTasks(page,scope,{loadingGraceMs:4000,onProjectOpened:()=>{openedProject=scope;}})),
    async leaveTargetTasks(page,scope) {
      if (openedProject?.projectId===scope.projectId) openedProject=undefined;
      await track(()=>leaveTargetTasks(page,scope));
    },
  };
  try { return await readTargetInventory(page,request,ops); }
  finally {
    // The overall deadline can expire before the reader invokes its ordinary
    // close. Attempt it only for the drawer this invocation actually opened.
    if (inFlight) await inFlight.catch(()=>{});
    if (openedProject && verifyPage) {
      await verifyPage();
      await leaveTargetTasks(page,openedProject);
    }
  }
}

// Inventory keeps its own verified tab outside the space used to issue controls.
export async function readInventorySpace({listTaskSpaces,taskSpace}, request, read=readTargetInventory) {
  const {task,entry,remember,enroll}=await openReadOnlySpace({listTaskSpaces,taskSpace},request,'本户智擎盘点');
  const tabs = await task.tabs();
  const tab = tabs[0];
  if (tabs.length !== 1 || tab.label !== 'p1' || tab.openedBy !== 'agent') throw new Error('无法核实本户专用盘点标签。');
  const blank = blankWorkspaceTab(tab.url);
  if (!entry && !blank) throw new Error('新盘点空间的专用标签已有页面。');
  // Reopen only the existing, agent-owned inventory tab after an official
  // login redirect. The destination is rebuilt from the authorized account.
  const recovery=entry && read===readTargetInventory && inventoryLoginTransfer(tab.url);
  let recoverDrawer = false, previousListDay;
  const originalAddress=tab.url;
  if (!blank && !recovery) {
    const url = new URL(originalAddress), filters = url.searchParams.getAll('filter');
    const list=url.pathname.replace(/\/$/u,'')===projectListPath;
    const oldDay=/^%22(\d{4}-\d{2}-\d{2})%22$/u.exec(url.searchParams.get('st'))?.[1];
    if (request.roomInventory===true && entry && read===readTargetInventory && list && oldDay && oldDay<request.statDate &&
        validProjectQuery(url,true,oldDay)) previousListDay=oldDay;
    if (url.origin!=='https://ad.oceanengine.com' || url.username || url.password || url.hash ||
        (!list && !url.pathname.startsWith(projectListPath+'/std-drawer/')) ||
        url.searchParams.getAll('aadvid').length!==1 || url.searchParams.get('aadvid')!==request.accountId ||
        (!previousListDay && !validProjectQuery(url,false,request.statDate))) {
      throw new Error('专用标签地址与本户智擎管理页不符。');
    }
    // Only the normal same-day path can recover an open drawer.
    recoverDrawer = !previousListDay && (!filters.length || ['{}','%7B%7D'].includes(filters[0]));
  }
  await remember?.();
  const enrollAfterRead = await enroll?.({tab, accountId: request.accountId, role: 'inventory'});
  const enrollVerifiedRead = async result => {
    if (result?.accountId === request.accountId && result.statDate === request.statDate && !result.issue &&
        result.projectEvidence?.complete === true && Array.isArray(result.projects) &&
        result.projectEvidence.total === result.projects.length) await enrollAfterRead?.();
    return result;
  };
  const page = task.page(tab.label);
  if (request.roomInventory) await verifyPage();
  if (recoverDrawer && read===readTargetInventory) {
    const scope={accountId:request.accountId,day:request.statDate};
    if (request.readPartialDetails) {
      const {recoverPremiumRead}=await import('../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs');
      await recoverPremiumRead(page,scope,request.roomInventory ? {roomReadSpaceId:task.spaceId} : undefined);
    }
    await closePreviousTargetDrawer(page,scope);
  }
  if (read!==readTargetInventory) return enrollVerifiedRead(await read(page,request));
  const ops=recovery?{...controls,prepareInventoryProjects:async (page,scope)=>{
    const spaces=(await listTaskSpaces()).filter(space=>space.name===entry.name);
    const [current,...extra]=await task.tabs();
    if (spaces.length!==1 || spaces[0].id!==entry.id || spaces[0].ownership!=='agent' ||
        spaces[0].profileId!==entry.profileId || extra.length || current?.label!==tab.label ||
        current.targetId!==tab.targetId || current.openedBy!=='agent' || current.url!==tab.url) {
      throw new Error('重新打开本户盘点页前，空间或标签归属已变化。');
    }
    await prepareInventoryProjects(page,scope,tab.url);
  }}:controls;
  async function prepareCurrentDay(page,scope) {
    const deadline=Date.now()+8000;
    const expired=()=>new Error('核实旧日项目列表超时，已保留原页面。');
    const check=work=>beforePageDeadline(deadline,work,expired);
    const previous={...scope,day:previousListDay};
    const observed=await check(()=>inspectInventoryProjects(page,previous));
    if (!observed.scopeKnown || observed.busy) {
      throw new Error(observed.reason || '前一统计日的项目列表仍在加载或查询范围待核，已保留原页面。');
    }
    const {verifyRoomListAccount}=await import('../simple/room-browser-read-page.mjs');
    const verified=await check(()=>verifyRoomListAccount(page,'smart',scope.accountId,{address:originalAddress}));
    const current=await check(verifyPage);
    if (verified!==originalAddress || current.url!==originalAddress || await check(()=>page.url())!==originalAddress) {
      throw new Error('更新盘点统计日前，原标签地址已变化。');
    }
    if (inventoryDay(Date.now())!==scope.day) throw new Error('盘点跨越北京时间统计日，请按新日期重读。');
    const destination=new URL(projectListPath,'https://ad.oceanengine.com');
    destination.searchParams.set('aadvid',scope.accountId);
    destination.searchParams.set('filter','{}');
    await page.goto(destination.href,{timeout:20_000});
    await prepareInventoryProjects(page,scope,undefined,{useLoadedList:true});
  }
  async function verifyPage() {
    const [current,...others]=(await listTaskSpaces()).filter(space=>space.id===task.spaceId || space.name===task.name);
    const [live,...extra]=await task.tabs();
    if (!current || others.length || current.id!==task.spaceId || current.name!==task.name || current.ownership!=='agent' ||
        current.createdBy!=='agent' || current.pinned || (request.profileId!==undefined && current.profileId!==request.profileId) ||
        extra.length || live?.label!==tab.label || live.openedBy!=='agent' || live.targetId!==tab.targetId) {
      throw new Error('专用盘点页归属已变化，本轮盘点待核。');
    }
    return live;
  }
  const result=request.roomInventory
    ? await readTargetInventoryOnRoomPage(page,request,{roomReadSpaceId:task.spaceId,verifyPage,
      prepareProjects:previousListDay?prepareCurrentDay:ops.prepareInventoryProjects})
    : await read(page,request,ops);
  if (request.roomInventory) await verifyPage();
  if (!result.projects.length && [result.issue,result.projectEvidence.issue].includes(inventoryLoginMessage)) {
    throw Object.assign(new Error(inventoryLoginMessage),
      {code:'EGO_INVENTORY_LOGIN'});
  }
  return enrollVerifiedRead(result);
}

function validateList(evidence, rows, limit) {
  if (!evidence || typeof evidence.complete !== 'boolean' || !count(evidence.pagesRead) || evidence.pagesRead > pageLimit ||
      !(evidence.total === null || count(evidence.total)) || !(evidence.pageSize === null || positive(evidence.pageSize)) ||
      !Array.isArray(rows) || rows.length > limit) throw new Error('盘点分页证据无效。');
  const ids = new Set(), perPage = new Map();
  for (const row of rows) {
    if (!numericId(row?.id) || ids.has(row.id) || !(positive(row.page) || (row.page === null && !evidence.complete))) {
      throw new Error('盘点对象缺少完整 ID、页码或同一清单内重复。');
    }
    ids.add(row.id);
    perPage.set(row.page,(perPage.get(row.page) || 0)+1);
  }
  if (!evidence.complete) return;
  const {total,pageSize,pagesRead} = evidence;
  const pages = total === 0 ? 1 : Math.ceil(total/pageSize);
  if (evidence.issue || total !== rows.length || pagesRead !== pages) throw new Error('完整盘点与分页记录数不符。');
  for (let n=1;n<=pages;n++) {
    const expected = total === 0 ? 0 : Math.min(pageSize,total-(n-1)*pageSize);
    if ((perPage.get(n) ?? 0) !== expected) throw new Error('盘点逐页 ID 明细与分页证据不符。');
  }
}

function normalizedProjectSwitches(raw) {
  const {listReadAt, rows} = raw.projectSwitches ?? {};
  if (!raw.projectEvidence.complete || !positive(listReadAt) || listReadAt < raw.startedAt || listReadAt > raw.readAt ||
      !Array.isArray(rows) || rows.length !== raw.projects.length) return null;
  const verified = [];
  for (const [index, row] of rows.entries()) {
    if (row?.id !== raw.projects[index].id || !positive(row.readAt) || row.readAt < raw.startedAt || row.readAt > listReadAt ||
        (typeof row.enabled !== 'boolean' && row.enabled !== null)) return null;
    checkScope(row,raw.accountId);
    verified.push({id:row.id,enabled:row.enabled,readAt:row.readAt});
  }
  return {listReadAt,rows:verified};
}

export function normalizeTargetInventory(raw, {accountId,statDate,startedAt}, receivedAt=Date.now()) {
  if (!numericId(accountId) || raw?.accountId !== accountId || raw.statDate !== statDate || !positive(startedAt) ||
      !positive(raw.readAt) || !positive(raw.startedAt) || raw.startedAt < startedAt || raw.readAt < raw.startedAt ||
      raw.readAt > receivedAt || inventoryDay(raw.startedAt) !== statDate || inventoryDay(receivedAt) !== statDate) {
    throw new Error('智擎盘点回执与本户、读取时间或北京时间统计日不符。');
  }
  checkScope(raw,accountId);
  validateList(raw.projectEvidence,raw.projects,projectLimit);
  const parents = new Map(), conflicts = new Map();
  let tasksRead = 0;
  for (const project of raw.projects) {
    checkScope(project,accountId);
    validateList(project.targetTaskEvidence,project.targetTasks,taskLimit-tasksRead);
    tasksRead += project.targetTasks.length;
    for (const task of project.targetTasks) {
      if (task.projectId != null && task.projectId !== project.id) throw new Error('盘点回执中任务行的父项目不符。');
      if (parents.has(task.id)) {
        if (!conflicts.has(task.id)) conflicts.set(task.id,[parents.get(task.id)]);
        conflicts.get(task.id).push(project.id);
      } else parents.set(task.id,project.id);
    }
  }
  const projects = raw.projects.map(project => {
    const observed = project.targetTasks.filter(task => !conflicts.has(task.id)).length;
    const targetTaskComplete = project.targetTaskEvidence.complete && observed === project.targetTasks.length;
    const targetTasks=project.targetTasks.map(task=>{
      const row=taskRow(task,task.page,project.id,accountId,statDate);
      if (Object.hasOwn(task,'detail')) {
        row.detail=targetTaskComplete && !raw.detailScopeIssue ? taskSettings(task.detail,accountId,row,true) : null;
        if (targetTaskComplete && task.pricing) {
          const pricing=taskPricing(task.pricing,accountId,row,true);
          if (pricing) {
            row.pricing=pricing;
            const budget=taskBudget(task.pricing.budget);
            if (budget && !row.detail?.budget) row.budget=budget;
          }
        }
        if (!row.detail && typeof task.detailIssue==='string') {
          row.detailIssue=reason({message:task.detailIssue},'未取得该任务的溢价详情。');
        }
      }
      return row;
    });
    return {...project,targetTasks,
      targetTaskComplete,targetTaskCount:observed || (targetTaskComplete ? 0 : null)};
  });
  const projectComplete = raw.projectEvidence.complete;
  const targetTaskComplete = projectComplete && !raw.issue && projects.every(project => project.targetTaskComplete);
  const complete = targetTaskComplete;
  const projectCount = projects.length || (projectComplete ? 0 : null);
  const verifiedTasks = parents.size-conflicts.size;
  const targetTaskCount = verifiedTasks || (targetTaskComplete ? 0 : null);
  const known = projects.length+verifiedTasks;
  const projectSwitches = normalizedProjectSwitches(raw);
  return {accountId,edition:'zhiqing',source:'oceanengine-browser',timeZone:'Asia/Shanghai',statDate,startedAt:raw.startedAt,readAt:raw.readAt,
    ...(raw.company!==undefined && {company:raw.company}),projectCount,targetTaskCount,projectComplete,targetTaskComplete,complete,unitCount:complete ? known : null,
    ...(projectSwitches && {projectSwitches}),
    knownUnitCount:known || (complete ? 0 : null),premiumMaterialCount:null,projects,
    evidence:{path:snapshotPath,projectList:raw.projectEvidence,
      ...(raw.detailScopeIssue && {detailScopeIssue:'补读时未能再次核实原清单或页面归属。'}),
      taskParentConflicts:Array.from(conflicts,([taskId,projectIds]) => ({taskId,projectIds})),
      issue:raw.issue ?? raw.projectEvidence.issue ?? projects.find(project => project.targetTaskEvidence.issue)?.targetTaskEvidence.issue ??
        (conflicts.size ? '同一任务 ID 在不同父项目出现，归属待核。' : null)}};
}

// A summary can legitimately have counts alone. Action evidence needs all
// independently paged IDs (even for zero), and never truncates a task list.
export function retainedTaskProjects(point) {
  if (point?.source!=='oceanengine-browser' || point.edition!=='zhiqing' || point.timeZone!=='Asia/Shanghai' ||
      !numericId(point.accountId) || !positive(point.startedAt) || point.complete!==true ||
      point.projectComplete!==true || point.targetTaskComplete!==true || point.evidence?.projectList?.complete!==true ||
      point.evidence.issue || point.evidence.detailScopeIssue || point.evidence.taskParentConflicts?.length) return null;
  validateList(point.evidence.projectList,point.projects,projectLimit);
  if (point.projectCount!==point.projects.length) return null;
  const ids=new Set(),projects=[];
  let bytes=2;
  for (const project of point.projects) {
    checkScope(project,point.accountId);
    if (project.targetTaskComplete!==true || project.targetTaskEvidence?.complete!==true ||
        project.targetTaskCount!==project.targetTasks?.length) return null;
    validateList(project.targetTaskEvidence,project.targetTasks,taskLimit-ids.size);
    const next={id:project.id,page:project.page,continuityFrom:point.readAt,targetTaskComplete:true,
      targetTaskCount:project.targetTaskCount,targetTasks:[]};
    bytes+=Buffer.byteLength(JSON.stringify(next))+1;
    for (const task of project.targetTasks) {
      if (ids.has(task.id) || task.projectId!==project.id) return null;
      ids.add(task.id);
      const row=taskRow(task,task.page,project.id,point.accountId);
      row.detail=taskSettings(task.detail,point.accountId,row,false);
      bytes+=Buffer.byteLength(JSON.stringify(row))+1;
      if (bytes>512*1024) return null;
      next.targetTasks.push(row);
    }
    projects.push(next);
  }
  return ids.size===point.targetTaskCount && bytes<=512*1024 ? projects : null;
}
