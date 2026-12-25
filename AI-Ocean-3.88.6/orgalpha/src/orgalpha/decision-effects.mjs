import {isDeepStrictEqual} from 'node:util';
import {gradeDecision} from './decision-grade.mjs';

const minute = 60_000;
const rank = {negative: -1, neutral: 0, positive: 1};
const pending = text => ({kind: 'uncertain', text});
const labels = {positive: '改善', negative: '走弱', neutral: '持平', watch: '未定'};
const patterns = {reversal: '先好后差', delayed: '延迟改善', flat: '基本持平', mixed: '各窗有分歧',
  positive: '各窗改善', negative: '各窗走弱', uncertain: '趋势未定'};

function pattern(rows, primary) {
  const levels = rows.map(row => row.level);
  if (rows.length < 2 || primary.level === 'watch') return 'uncertain';
  if (levels.every(level => level === 'neutral')) return 'flat';
  if (levels.every(level => level === 'positive')) return 'positive';
  if (levels.every(level => level === 'negative')) return 'negative';
  const scores = levels.filter(level => level !== 'watch').map(level => rank[level]);
  const rises = scores.some((value, i) => i && value > scores[i - 1]);
  const falls = scores.some((value, i) => i && value < scores[i - 1]);
  if (rises && falls) return 'mixed';
  if (falls && scores[0] === 1 && levels.at(-1) === 'negative') return 'reversal';
  if (rises && levels.at(-1) === 'positive') return 'delayed';
  return levels.includes('watch') ? 'uncertain' : 'mixed';
}

function reading({minutes, level, cost, pace}) {
  if (level === 'neutral' && cost < 0) return {minutes, level: 'watch', label: '成本下降、速度持平'};
  if (cost !== null || level === 'watch') return {minutes, level, label: labels[level]};
  const label = level === 'positive' ? '从无到有' : pace < 0 ? '降为零' : '零转化且耗速上升';
  return {minutes, level, label};
}

function describe(rows, compact) {
  if (!rows.length) return '无可比读数';
  const label = row => compact ? labels[row.level] : row.label;
  if (rows.every(row => label(row) === label(rows[0]))) {
    return rows.map(row => row.minutes).join('、') + '分钟' + label(rows[0]);
  }
  return rows.map(row => row.minutes + '分钟' + label(row)).join('、');
}

function figures({before, after}, key, unit, pace) {
  const a = before[key], b = after[key];
  const counts = `${a}→${b}${unit}`;
  if (!a || !b || !before.spendFen || !after.spendFen) return counts + '，成本不可比';
  const price = part => {
    const n = BigInt(part[key]);
    const fen = (BigInt(part.spendFen) + n / 2n) / n;
    return fen ? `${fen / 100n}.${String(fen % 100n).padStart(2, '0')}` : '不足0.01';
  };
  const speed = pace < 0 && b >= a ? '，速度放慢' : pace > 0 && b <= a ? '，速度加快' : '';
  const approx = before.spendFen % a || after.spendFen % b ? '约' : '';
  return `${counts}${speed}，每${unit}${approx}${price(before)}→${price(after)}元`;
}

export function decisionEffects(room, episode, grade) {
  const {changes, windows, primary} = episode ?? {};
  if (!room || !Array.isArray(changes) || !changes.length || !changes.every(c => Number.isSafeInteger(c?.at)) ||
      !Array.isArray(windows) || !windows.every(w => Number.isSafeInteger(w?.minutes)) ||
      new Set(windows.map(w => w.minutes)).size !== windows.length) return pending('操作或窗口缺失，效果未定。');
  const cutoff = room.endedAt - 10 * minute;
  if (grade?.level === 'closing' || episode.closing || episode.strategy === 'closing' ||
      episode.reason?.code === 'closing' || changes.at(-1).at >= cutoff) return pending('下播收尾，仅记录过程。');
  if (episode.ambiguousPause) return pending('暂停原因待核，仅记录过程。');
  if (episode.strategy === 'managed' || changes.some(c => c.source === 'managed')) return pending('托管操作单独复核。');
  const main = windows.find(w => w.minutes === primary);
  if (room.reportRegressed || room.historyOnly && room.corrected || main?.status === 'corrected' ||
      episode.corrected && !windows.some(w => w.status === 'corrected')) return pending('读数涉及订正，效果未定。');
  const local = grade?.signals?.basis === 'preSettlement';
  if (main?.status !== (local ? 'uncertain' : 'ready') || primary < 10 ||
      episode.quality !== (local ? 'observed' : 'comparable') || !main.before || !main.after ||
      typeof main.before !== 'object' || typeof main.after !== 'object') {
    return pending('缺少至少10分钟的可比主窗，效果未定。');
  }

  const ad = 'payments' in main.before;
  const company = ad ? 'orgalpha' : 'orgbravo';
  const key = ad ? 'payments' : 'orders';
  const analysis = room.orderAnalysis;
  if (room.company !== undefined && room.company !== company || episode.company !== undefined && episode.company !== company ||
      episode.roomId !== undefined && episode.roomId !== room.roomId || room.demo || room.conflict || room.mixed ||
      room.overlap || room.incomplete || room.identified === false || ad && (room.paired || room.adConflict ||
        room.adEligible === false) || analysis && (!ad || analysis.source !== 'ad' || analysis.scope !== 'room')) {
    return pending('场次归属或核算口径待核，效果未定。');
  }
  if (changes.every(c => c.action === 'pause') && (episode.corrected || !main.before.spendFen || !main.after.spendFen ||
      !main.before[key] && !main.after[key])) return pending('暂停前后缺少可比读数，效果未定。');
  const checked = gradeDecision(room, episode);
  if (!checked.signals.windows.length || checked.level !== grade?.level ||
      !isDeepStrictEqual(checked.signals, grade.signals)) return pending('可比读数不足，效果未定。');
  const pause = changes.some(c => c.action === 'pause');
  const rows = grade.signals.windows.filter(signal => {
    const {through} = windows.find(w => w.minutes === signal.minutes).after;
    return !(pause && through > cutoff || through >= room.operatorCorrectionFrom);
  }).map(reading);
  const center = rows.find(row => row.minutes === primary);
  if (!center) return pending('主窗涉及收尾或订正，效果未定。');
  const short = rows.filter(row => row.minutes < primary);
  const long = rows.filter(row => row.minutes > primary);
  const kind = pattern(rows, center);
  const measure = ad ? '广告归因付费' : '企业乙实单';
  const signal = grade.signals.windows.find(row => row.minutes === primary);
  const detail = figures(main, key, ad ? '次' : '单', signal.pace);
  if (local) {
    const direction = grade.signals.longReversal ? '各窗方向相反' : '局部' + center.label;
    const caution = (grade.signals.accountTiming === 'aggregate' ? '旧记录仅有整场截止时间，分户起点待核。' : '') +
      '结算有订正，仅供观察，不计票，不能归因。';
    const observation = measure + '首笔前与末笔后约' + primary + '分钟，';
    const full = observation + detail + '，' + direction + '。' + caution;
    return pending(full.length <= 105 && !/\d{7}/u.test(detail) ? full : observation + direction + '。' + caution);
  }
  const render = (compact, numbers) => `${measure}按首笔前与末笔后对照，短窗${describe(short, compact)}，` +
    `主窗${describe([center], compact)}${numbers}，长窗${describe(long, compact)}。${patterns[kind]}，仅看同期变化，不能归因。`;
  const full = render(false, `（${detail}）`);
  if (full.length <= 105 && !/\d{7}/u.test(detail)) return {kind, text: full};
  const brief = render(false, '');
  return {kind, text: brief.length <= 105 ? brief : render(true, '')};
}
