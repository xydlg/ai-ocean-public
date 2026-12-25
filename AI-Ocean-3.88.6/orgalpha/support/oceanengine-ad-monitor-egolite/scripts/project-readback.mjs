import { setTimeout as delay } from 'node:timers/promises';
import { matchesProjectList, unfilteredProjectScope } from './zhiqing-controls.mjs';
import { inspectTable, projectRoot } from './zhiqing-ego.mjs';

const idPattern = /^\d{1,180}$/u;
class ScanIssue extends Error {}

// A page RPC can stop responding mid-scan. Bound the wait as well as the age of its result.
export async function beforePageDeadline(deadline, read, expired) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw expired();
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(expired()), remaining); });
  try {
    const value = await Promise.race([read(), timeout]);
    if (Date.now() >= deadline) throw expired();
    return value;
  } finally { clearTimeout(timer); }
}

function projectSet(ids, limit = Infinity) {
  if (!Array.isArray(ids) || ids.length > limit ||
      ids.some(id => typeof id !== 'string' || !idPattern.test(id)) || new Set(ids).size !== ids.length) {
    throw new TypeError('项目清单须为不重复的完整数字 ID 数组，本场清单最多 5000 项。');
  }
  return new Set(ids);
}

// Uses the caller's controlled page. Browser operations are reload and pagination only.
export async function captureProjectReadback(page, { accountId, timeZone, revision, projectIds, otherProjectIds = [] }) {
  if (typeof accountId !== 'string' || !idPattern.test(accountId) || !Number.isSafeInteger(revision) || revision < 1 ||
      typeof timeZone !== 'string' || !timeZone) throw new TypeError('需要已登记的户号、清单版本和场次时区。');
  const expected = projectSet(projectIds, 5000), other = projectSet(otherProjectIds);
  if (projectIds.some(id => other.has(id))) throw new TypeError('本场和已核实其他归属的项目清单重叠。');
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year:'numeric', month:'2-digit', day:'2-digit' });
  const requestAt = Date.now();
  let capturedAt = new Date(requestAt).toISOString();
  const day = calendar.format(requestAt);
  const states = new Map(), unlisted = [];
  const snapshot = () => inspectTable(page, 'projects', false, false, projectIds);
  function checkScope(view) {
    if (!unfilteredProjectScope(view, accountId, day)) throw new ScanIssue('户号、日期、筛选、搜索或页面状态无法确认。');
    if (calendar.format(Date.now()) !== day) throw new ScanIssue('扫描跨越统计日。');
  }

  const scanExpired = () => new ScanIssue('本遍全量回读超过 120 秒，请重新核对。');
  async function stablePage(deadline, wantedPage, previousIds) {
    const until = Math.min(Date.now() + 8000, deadline);
    const expired = () => Date.now() >= deadline ? scanExpired() : new ScanIssue('分页不完整、明细重复或页面未稳定。');
    let lastSignature;
    while (Date.now() < until) {
      const view = await beforePageDeadline(until, snapshot, expired);
      if (view && !view.busy && view.scopeKnown) {
        checkScope(view);
        if (view.pagerKnown && (!wantedPage || view.page === wantedPage) &&
            Number.isSafeInteger(view.page) && view.page > 0 && Number.isSafeInteger(view.total) && view.total >= 0 &&
            Number.isSafeInteger(view.size) && view.size > 0 && Array.isArray(view.rows)) {
          const ids = view.rows.map(row => row.id);
          const pages = Math.max(1, Math.ceil(view.total / view.size));
          const correctRows = view.rows.length === Math.min(view.size, view.total - (view.page - 1) * view.size);
          const allIds = ids.every(id => typeof id === 'string' && idPattern.test(id)) && new Set(ids).size === ids.length;
          if (view.page <= pages && view.hasNext === (view.page < pages) && correctRows && allIds &&
              (view.total > 0 || view.empty) && (!previousIds || !ids.some(id => previousIds.has(id)))) {
            const signature = JSON.stringify([view.total,view.page,view.size,view.updated,view.sortKey,view.rows]);
            if (signature === lastSignature && Date.now() < until) return view;
            lastSignature = signature;
          } else lastSignature = undefined;
        } else lastSignature = undefined;
      } else lastSignature = undefined;
      const remaining = until - Date.now();
      if (remaining > 0) await delay(Math.min(120,remaining));
    }
    throw expired();
  }

  function result(complete, evidence) {
    return { accountId, revision, complete, capturedAt, projects:projectIds.filter(id => states.has(id))
      .map(id => ({id, switch:states.get(id)})), evidence, unlistedProjectIds:unlisted };
  }
  async function scan(firstPass) {
    const deadline = Date.now() + 120_000;
    const read = work => beforePageDeadline(deadline, work, scanExpired);
    const seen = new Set();
    states.clear();
    unlisted.length = 0;
    if (!matchesProjectList(await read(() => page.url()), accountId)) throw new ScanIssue('当前地址不是本户无筛选项目列表。');
    const before = await read(snapshot);
    if (!before || before.busy) throw new ScanIssue('请等待当前项目列表就绪。');
    checkScope(before); // Do not reload another account, a dirty editor or a filtered list.
    await read(() => {
      if (firstPass) capturedAt = new Date(Date.now()).toISOString();
      return page.reload();
    });
    let view = await stablePage(deadline);
    if (view.page > 1) {
      await read(() => page.click(projectRoot + ' ul.ovui-page-turner li:text-is("1")', {label:'回到全量项目第一页'}));
      view = await stablePage(deadline, 1, new Set(view.rows.map(row => row.id)));
    }
    const { total, size, updated, sortKey } = view;
    let pagesRead = 0;
    for (;;) {
      if (view.total !== total || view.size !== size || view.updated !== updated || view.sortKey !== sortKey) {
        throw new ScanIssue('项目总数、每页数量、排序或更新时间在分页间发生变化。');
      }
      pagesRead++;
      for (const row of view.rows) {
        if (seen.has(row.id)) throw new ScanIssue('跨页项目 ID 重复。');
        seen.add(row.id);
        if (expected.has(row.id)) states.set(row.id, row.switchOn === true ? 'on' : row.switchOn === false ? 'off' : 'unknown');
        else if (!other.has(row.id)) {
          if (unlisted.length === 5000) throw new ScanIssue('归属待核项目超过 5000 个，已列出前 5000 个，请核对后重读。');
          unlisted.push(row.id);
        }
      }
      if (!view.hasNext) break;
      await read(() => page.click(projectRoot + ' ul.ovui-page-turner > li:has(.ovui-page-turner__next-icon)', {label:'核对下一页全量项目'}));
      view = await stablePage(deadline, pagesRead + 1, seen);
    }
    if (seen.size !== total) throw new ScanIssue('全页项目数与平台记录数不符。');
    const fingerprint = JSON.stringify([total, size, sortKey, updated, [...seen], [...states]]);
    if (Date.now() >= deadline) throw scanExpired();
    return {pagesRead, total, fingerprint};
  }

  try {
    const first = await scan(true);
    let summary = '无筛选项目列表刷新后核对 ' + first.pagesRead + ' 页、' + first.total + ' 个项目。';
    if (first.pagesRead > 1) {
      const second = await scan(false);
      if (first.fingerprint !== second.fingerprint) {
        return result(false, '两次独立刷新全页回读的项目清单、顺序、开关、分页或更新时间不同，请重新核实。');
      }
      summary = '两次独立刷新后逐页复核 ' + second.pagesRead + ' 页、' + second.total + ' 个项目。';
    }
    if (unlisted.length) return result(false, summary + '发现 ' + unlisted.length + ' 个归属待核项目。');
    if (states.size !== expected.size || [...states.values()].includes('unknown')) {
      return result(false, summary + '本场清单中有项目未找到或开关状态未知。');
    }
    return result(true, summary);
  } catch (error) {
    return result(false, error instanceof ScanIssue ? error.message : '页面读取或分页操作失败，请重新核实完整列表。');
  }
}
