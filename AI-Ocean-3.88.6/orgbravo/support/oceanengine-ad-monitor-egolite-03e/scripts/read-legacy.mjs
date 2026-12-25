import { performance } from 'node:perf_hooks';
import { goToUnitPage, isBlankTab, matchesLegacyList, prepareUnitList, unfilteredUnits } from './legacy-list.mjs';
import { readUnitMaterials } from './legacy-material.mjs';

function checkStartTab(url, accountId) {
  if (isBlankTab(url)) return;
  if (!matchesLegacyList(new URL(url), accountId, true)) {
    throw new Error('请使用所选户的旧版项目页、单元页，或本户专用空间的新空白页。');
  }
}

function dayInZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) throw new Error('需要传入客户端 IANA 时区。');
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

/** 在已经取得控制的 ego lite 本户标签内执行一次只读采集；空间交回由调用方完成。 */
export async function readLegacyRound(page, { accountId, timeZone, includeAllMaterials = false, fullData = false, positiveSpendOnly = false,
  includePayments = true, includeMaterialPayments = includePayments, includeFunnel = fullData && positiveSpendOnly,
  allowApproximateMaterials = false, useLoadedList = false }) {
  if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) throw new Error('需要完整的数字户号字符串。');
  const started = performance.now();
  const day = dayInZone(timeZone);
  const filteredFullData = fullData === true && positiveSpendOnly === true;
  const retainMaterialMismatch = filteredFullData && includePayments === false && includeMaterialPayments === true;
  const scope = { accountId, day, includeFunnel, includePayments, fullData, positiveSpendOnly: filteredFullData, useLoadedList };
  checkStartTab(await page.url(), accountId);
  const first = await prepareUnitList(page, scope);
  const listReadAt = new Date().toISOString();
  const firstPageMs = Math.round(performance.now() - started);
  const count = first.totalCount;
  if (!Number.isSafeInteger(count) || count < 0 ||
      (count > 0 && (!Number.isSafeInteger(first.pageSize) || first.pageSize < 1))) {
    throw new Error('没有读到可靠的单元数量或分页大小。');
  }
  const pageCount = count === 0 ? 1 : Math.ceil(count / first.pageSize);
  const units = [];
  const seenIds = new Set();
  const listUpdates = new Set();
  let materialsMs = 0;
  async function readMaterial(unit, listPage, openingRetry) {
    const before = performance.now();
    try {
      const material = await readUnitMaterials(page, {...scope, unit, listPage, includeMaterialPayments, retainMaterialMismatch,
        includeAllMaterials:includeAllMaterials || filteredFullData, allowApproximateMaterials, openingRetry});
      const readMs = Math.round(performance.now() - before);
      materialsMs += readMs;
      return {...material, readMs};
    } catch (cause) {
      throw new Error('读取单元 ' + unit.id + ' 素材失败：' + cause.message, {cause});
    }
  }
  let listing = first;
  for (let number = 1; number <= pageCount; number++) {
    if (number > 1) listing = await goToUnitPage(page, number, scope);
    if (listing.accountId !== accountId || listing.date !== day || listing.totalCount !== count ||
        listing.page !== number || (count > 0 && listing.pageSize !== first.pageSize)) {
      throw new Error('读取期间账户、日期或单元分页发生变化，本轮无法合计。');
    }
    listUpdates.add(listing.updated);
    const deferred = [];
    let eligible = 0;
    for (const [index, unit] of listing.units.entries()) {
      if (typeof unit.id !== 'string' || !/^\d+$/u.test(unit.id) || seenIds.has(unit.id) ||
          !Number.isFinite(unit.spend) || unit.spend < (unfilteredUnits(scope) ? 0 : 0.1)) {
        throw new Error('单元 ID 或消耗与当前筛选结果不符，本轮无法合计。');
      }
      seenIds.add(unit.id);
      // 关闭抽屉的恢复路径可能回到第一页。只有后页才需复核列表页码。
      if (number > 1 && index > 0) await goToUnitPage(page, number, scope);
      const canDefer = retainMaterialMismatch && index + 1 < listing.units.length;
      const {deferredOpening, ...material} = await readMaterial(unit, number, canDefer ? 'deferred' : 'immediate');
      const result = {...unit, material};
      units.push(result);
      if (deferredOpening) deferred.push(result);
      else if (['table','empty','live'].includes(material.kind)) eligible = deferred.length;
    }
    // 只补本页最后一次成功读取之前的候选。每个候选均保留一次尚未用过的名称点击。
    for (const result of deferred.slice(0, eligible)) {
      const current = await goToUnitPage(page, number, scope);
      const target = current.units.find(unit => unit.id === result.id && unit.name === result.name);
      if (target) {
        const retry = await readMaterial(target, number, 'pageEnd');
        if (retry.kind === 'unverified') retry.issue = result.material.issue + '。' + retry.issue;
        result.material = {...retry, readMs:result.material.readMs + retry.readMs};
      } else {
        result.material.issue += '。页尾复核时原页未找到同一单元';
      }
    }
  }
  if (units.length !== count) throw new Error('平台显示 ' + count + ' 个单元，实际读到 ' + units.length + ' 个，本轮无法合计。');
  if (dayInZone(timeZone) !== day) throw new Error('取数期间已跨日，请用新日期开始下一轮。');
  units.sort((a, b) => b.spend - a.spend);
  const timing = { firstPageMs, materialsMs, totalMs: Math.round(performance.now() - started) };
  return {
    edition: '旧版', accountId, ...(fullData && {fullData:true}), ...(filteredFullData && {spendFilterMinFen:10}), date: day, updated: first.updated, listReadAt, listUpdates: [...listUpdates],
    accountSpend: first.accountSpend, summary: first.summary, totalCount: count, units, timing,
    ...(scope.includeFunnel ? { funnelColumns: first.funnelColumns } : {}),
  };
}
