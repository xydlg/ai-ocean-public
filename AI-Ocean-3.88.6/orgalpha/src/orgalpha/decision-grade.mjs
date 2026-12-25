import {knownDecisionEdition, localChange, localReceipt} from './decision-local.mjs';

const minute = 60_000;
const horizons = [3, 5, 10, 20, 30];
const strategies = ['scale', 'control', 'switch', 'test', 'recover', 'rollback', 'mixed'];
const metric = n => Number.isSafeInteger(n) && n >= 0;
const duration = part => part.through - part.from;

// 以操作前为基准，变化不超过 10% 视为基本持平。交叉相乘避免取整影响边界。
function trend(before, after, beforeBase, afterBase) {
  const left = BigInt(before) * BigInt(afterBase);
  const right = BigInt(after) * BigInt(beforeBase);
  const delta = (right - left) * 10n;
  return delta > left ? 1 : delta < -left ? -1 : 0;
}

function validWindows(windows) {
  if (!Array.isArray(windows) || windows.length > horizons.length) return false;
  const minutes = Array.from(windows, w => w?.minutes);
  return minutes.every(n => horizons.includes(n)) && new Set(minutes).size === minutes.length;
}

function validReadings(window, key) {
  const {before, during, after, minutes} = window;
  const span = minutes * minute;
  const valid = part => metric(part?.[key]) && metric(part.spendFen) && metric(part.from) &&
    metric(part.through) && part.through > part.from && !(key === 'orders' ? 'payments' in part : 'orders' in part);
  if (![before, after].every(part => valid(part) && duration(part) >= span && duration(part) <= span + 2 * minute) ||
      before.through >= after.from) return false;
  return !Object.hasOwn(window, 'during') || valid(during) &&
    before.through === during.from && after.from === during.through;
}

function validPair(window, key, episode, room) {
  const {before, after} = window;
  return window.during && validReadings(window, key) && before.from >= room.startedAt && after.through <= room.endedAt &&
    before.through <= episode.at && episode.at - before.through <= 2 * minute &&
    after.from >= episode.until && after.from - episode.until <= 2 * minute;
}

function direction(strategy, burn, pace, cost, before, after) {
  if (cost === null) {
    if (before && !after) return 'negative';
    if (!before && !after) return burn > 0 ? 'negative' : 'watch';
    return strategy === 'control' && burn > 0 ? 'watch' : 'positive';
  }
  if (cost > 0 || pace < 0 && cost === 0) return 'negative';
  if (pace < 0) return 'watch';
  if (pace > 0 || strategy !== 'scale' && cost < 0) return 'positive';
  return 'neutral';
}

function compare({minutes, before, after}, key, strategy) {
  const a = before[key], b = after[key];
  const burn = trend(before.spendFen, after.spendFen, duration(before), duration(after));
  const pace = trend(a, b, duration(before), duration(after));
  const spending = before.spendFen > 0 && after.spendFen > 0;
  const cost = spending && a && b ? trend(before.spendFen, after.spendFen, a, b) : null;
  const activation = !before.spendFen && !a && after.spendFen && b && strategy === 'scale';
  const level = spending || activation ? direction(strategy, burn, pace, cost, a, b) : 'watch';
  return {minutes, burn, pace, cost, level};
}

export function decisionSignal(strategy, windows, primary) {
  if (!validWindows(windows) || !strategies.includes(strategy) || strategy === 'mixed') return 'neutral';
  const window = windows.find(row => row.minutes === primary);
  if (window?.status !== 'ready' || !window.before || typeof window.before !== 'object' || primary < 10) return 'neutral';
  const key = 'payments' in window.before ? 'payments' : 'orders';
  const ready = windows.filter(w => w.status === 'ready');
  const sequence = Object.hasOwn(window, 'during');
  if (!ready.every(w => Object.hasOwn(w, 'during') === sequence && validReadings(w, key))) return 'neutral';
  const {level} = compare(window, key, strategy);
  if (level !== 'positive' && level !== 'negative') return 'neutral';
  const opposite = level === 'positive' ? 'negative' : 'positive';
  if (ready.some(w => w.minutes > primary && compare(w, key, strategy).level === opposite)) return 'neutral';
  return level === 'positive' ? 'favorable' : 'adverse';
}

function explanation(main, signals) {
  const {level, pace, cost} = main;
  if (signals.longReversal) return '主窗与长窗方向相反，暂不判定效果';
  if (signals.shortReversal) return level === 'positive' ?
    '主窗改善，短窗出现反向信号' : '主窗走弱，短窗出现反向信号';
  if (level === 'watch') {
    if (cost !== null) return '成本下降但转化放慢，需复核减量风险';
    if (pace > 0) return '缺少可比成本，需复核耗速和转化';
    return '同期消耗或转化不足，无法比较成本';
  }
  if (level === 'neutral') {
    if (cost < 0) return '成本下降，转化速度未明显加快';
    const longer = signals.windows.filter(w => w.minutes > main.minutes);
    if (longer.some(w => w.level === 'negative')) return '主窗转化速度和成本基本持平，长窗出现风险信号';
    if (longer.some(w => w.level === 'positive')) return '主窗转化速度和成本基本持平，长窗出现改善信号';
    return '主窗转化速度和成本基本持平';
  }
  if (level === 'positive') {
    if (cost === null) return '末笔后出现转化，前段成本无法核算';
    return pace > 0 ? '转化加快，成本未明显上升' : '成本下降，转化速度基本持平';
  }
  if (cost !== null) return cost > 0 ? '转化成本明显上升' : '转化放慢，成本未明显下降';
  if (!pace) return '耗速上升，前后均无转化';
  return signals.duringCount > 0 ? '操作期间有转化，末笔后主窗有消耗但零转化' : '末笔后主窗有消耗，转化降为零';
}

export function pauseTouchesClosing(room, changes, window) {
  return window?.after?.through > room.endedAt - 10 * minute && changes.some(c => c.action === 'pause');
}

export function gradeDecision(room, episode) {
  const signals = {windows: [], duringCount: null, shortReversal: false, longReversal: false};
  const result = (level, reason) => ({level, reason, signals});
  if (!room || !Array.isArray(episode?.changes) || !episode.changes.length) return result('path', '操作记录不完整');
  const {changes, strategy, windows} = episode;
  if (episode.closing || strategy === 'closing' || episode.reason?.code === 'closing' ||
      room.endedAt - changes.at(-1)?.at <= 10 * minute) return result('closing', '下播收尾，单独复盘');
  if (episode.ambiguousPause) return result('path', '暂停原因待核，仅保留操作过程');
  if (strategy === 'managed' || changes.some(c => c?.source === 'managed')) return result('path', '托管操作，单独复核');
  if (!metric(episode.at) || !metric(episode.until) || episode.at !== changes[0]?.at ||
      !changes.every((c, i) => metric(c?.at) && c.at >= (i ? changes[i - 1].at : room.startedAt) && c.at < episode.until &&
        ['manual', 'platform'].includes(c.source) && c.source === changes[0].source)) {
    return result('path', '操作时点或来源待核');
  }
  const local = localReceipt(room);
  if (!local && room.mature === false || room.settled === false || room.complete === false || room.reportRegressed ||
      room.demo || room.conflict || room.overlap || room.mixed || room.incomplete || room.identified === false ||
      episode.roomId !== undefined && episode.roomId !== room.roomId || episode.complete !== true ||
      episode.ownerEvidence !== undefined || !strategies.includes(strategy)) {
    return result('path', '操作记录或归属依据不完整');
  }
  if (!changes.every(knownDecisionEdition)) return result('path', '项目版别待核，记录路径和同期读数');
  if (!validWindows(windows)) return result('path', '窗口缺失或重复');
  const primary = windows.find(w => w.minutes === episode.primary);
  const pause = changes.some(c => c.action === 'pause');
  if (pauseTouchesClosing(room, changes, primary)) return result('closing', '暂停对照时段涉及下播收尾，单独复盘');
  const boundary = room.operatorCorrectionFrom;
  if (boundary !== undefined && (!metric(boundary) || boundary < room.startedAt || boundary > room.endedAt ||
      primary?.after?.through >= boundary) || room.receiptCorrected && boundary === undefined && !local) {
    return result('path', '窗口涉及订正，保留操作过程');
  }
  if (primary?.status === 'corrected' || episode.corrected && !windows?.some(w => w.status === 'corrected')) {
    return result('path', '窗口涉及订正，保留操作过程');
  }
  if (!primary?.before || typeof primary.before !== 'object' || !primary.after || episode.quality === 'incomplete') {
    return result('path', '缺少完整的前后读数');
  }
  if (primary.status === 'interference') return result('watch', '同期有其他操作或窗口重叠，仅观察');
  if (primary.status === 'partial') return result('watch', '前后观测时长不足，仅观察');
  if (primary.status !== (local ? 'uncertain' : 'ready')) return result('path', '同期读数或操作时点待核');
  if (strategy === 'mixed') return result('watch', '组合调整方向不明，仅观察');

  const ad = 'payments' in primary.before;
  const company = ad ? 'orgalpha' : 'orgbravo';
  const analysis = room.orderAnalysis;
  if (room.company !== undefined && room.company !== company || episode.company !== undefined && episode.company !== company ||
      room.partial || room.ordersPartial || ad && (room.adConflict || room.adEligible === false) ||
      analysis && (!ad || analysis.source !== 'ad' || analysis.scope !== 'room')) {
    return result('path', '场次归属或核算口径待核');
  }
  const key = ad ? 'payments' : 'orders';
  const ordered = horizons.map(n => windows.find(w => w.minutes === n));
  let comparable;
  if (local) {
    if (episode.quality !== 'observed' || episode.corrected || primary.minutes < 10 ||
        windows.some(w => w.status === 'ready') || changes.every(c => c.action === 'pause') ||
        !changes.every(localChange) ||
        episode.until - changes.at(-1).at > 2 * minute + 1) return result('path', '结算有订正，局部读数不足');
    comparable = ordered.filter(w => w?.status === 'uncertain' && validPair(w, key, episode, room) &&
      (w.before.spendFen || w.after.spendFen) && w.after.through < room.endedAt &&
      (!pause || w.after.through <= room.endedAt - 10 * minute));
    if (!comparable.includes(primary)) return result('path', '结算有订正，局部读数不足');
    signals.basis = 'preSettlement';
    if (room.archivedAccountTotals) signals.accountTiming = 'aggregate';
  } else {
    comparable = ordered.filter(w => w?.status === 'ready' && !(w.after?.through >= boundary));
    if (!comparable.every(w => validPair(w, key, episode, room))) return result('path', '同期读数不完整或口径不一致');
  }
  signals.windows = comparable.map(w => compare(w, key, strategy));
  const main = signals.windows.find(w => w.minutes === primary.minutes);
  if (!main || primary.minutes < 10 || !local && episode.quality !== 'comparable') {
    return result('watch', primary.minutes < 10 ? '仅短窗可比，继续观察' : '缺少可比的十分钟主窗，仅观察');
  }
  signals.duringCount = primary.during[key];
  const opposite = main.level === 'positive' ? 'negative' : main.level === 'negative' ? 'positive' : null;
  signals.shortReversal = signals.windows.some(w => w.minutes < primary.minutes && w.level === opposite);
  signals.longReversal = signals.windows.some(w => w.minutes > primary.minutes && w.level === opposite);
  if (local) {
    const trend = signals.longReversal ? '各窗方向相反' : main.level === 'positive' ? '有改善迹象' :
      main.level === 'negative' ? '有走弱迹象' : main.level === 'neutral' ? '基本持平' : '方向未定';
    return result(opposite ? 'watch' : 'path', '结算有订正，播中' + main.minutes + '分钟窗' + trend + '，仅观察，不计票');
  }
  return result(signals.longReversal ? 'conflict' : main.level, explanation(main, signals));
}
