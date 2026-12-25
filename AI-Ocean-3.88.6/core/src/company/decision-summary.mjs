import {gradeDecision} from './decision-grade.mjs';
import {decisionCheckpoints} from './decision-steps.mjs';

const minute = 60_000, limit = 390;
const labels = new Map([
  ['path', '仅记录过程'], ['watch', '仅观察'], ['neutral', '方向不明'],
  ['positive', '单组支持'], ['negative', '风险反例'], ['conflict', '不同窗口方向不一致']
]);
const metric = n => Number.isSafeInteger(n) && n >= 0 && n < 1_000_000;
const money = n => Number.isSafeInteger(n) && n >= 0 && n < 100_000_000;
const yuan = n => (n / 100).toFixed(2).replace(/\.00$/u, '');
const minutes = ms => ms < minute ? '不足1分钟' : '约' + Math.round(ms / minute) + '分钟';
const closingNote = '操作或对照时段涉及下播收尾，仅作记录，不评价效果。';
const notes = new Set([closingNote, '暂停前后缺少可比较的消耗，仅作记录。', '仅凭暂停记录不能确定操作原因或效果。',
  '暂无可单独对照的前后读数。', '暂无可单独比较的前后读数。', '未取得可核对的投手操作记录。',
  '未取得可核验的投手操作记录。', '归属或效果待核，不计入验证。', '暂无能单独评价的调控操作。']);
const countLine = /^(?:人工操作回执 \d+ 笔(?:、平台投手日志 \d+ 笔)?|平台投手日志 \d+ 笔|共 \d+ 组操作)，(?:(?:开启|暂停|调整溢价|调整预算|调整出价) \d+ [次笔]、?){1,5}。$/u;
const booked = /^起量预约 \d+ 笔，开播后(?:(?:约 \d+|不足 1) 分钟 \d+\.\d{2} 元、?){1,6}等?。$/u;
const bookingWindow = /^第 \d+ 笔前(?:约 \d+|不足 1) 分钟消耗 \d+\.\d{2} 元，归因付费 \d+ 次，后(?:约 \d+|不足 1) 分钟消耗 \d+\.\d{2} 元，归因付费 \d+ 次。$/u;

function legacy(fallback, ad, closingOnly) {
  const lines = typeof fallback === 'string' ? fallback.slice(0, 2048).match(/[^。]+。/gu) ?? [] : [];
  const kept = new Set();
  let reservation = '', observation = '';
  for (const line of lines) {
    if (/\d{7}/u.test(line)) continue;
    if (notes.has(line) || countLine.test(line) || !closingOnly && /^可对照 \d+ [组笔]。$/u.test(line) ||
        !ad && /^(?:原户组时段内有 \d+ 条平台日志|含(?:(?:调价|预算调整) \d+ 笔、?){1,2}候选)。$/u.test(line)) kept.add(line);
    if (ad && booked.test(line)) reservation = line;
    if (ad && bookingWindow.test(line)) observation = line;
  }
  if (closingOnly) kept.add(closingNote);
  const stats = [...kept].join('');
  if (!reservation) return [stats];
  const note = '预约额度不计入加预算或实际消耗。';
  const result = observation ? observation + '仅作同期观察。' : '缺少可单独对照的窗口，仅记录预约。';
  const short = reservation.replace(/、.*$/u, '等。');
  return [stats + reservation + note + result, stats + short + note + result, stats + short + note + '仅记录预约。'];
}

function movement({action, previous, next, compound, rateBefore, rateAfter}) {
  if (action === 'pause') return '暂停';
  if (action === 'enable') return '开启';
  if (!money(previous) || !money(next) || !previous || !next || previous === next) return '';
  if (action === 'adjust') return previous < 100 && next < 100 ? `溢价${previous}%→${next}%` : '';
  if (action !== 'bid' && action !== 'budget') return '';
  const label = action === 'budget' ? next > previous ? '加预算' : '减预算' : next > previous ? '提价' : '降价';
  const rate = compound && metric(rateBefore) && metric(rateAfter) && rateBefore < 100 && rateAfter < 100 ?
    `并调溢价${rateBefore}%→${rateAfter}%` : '';
  return `${label}${yuan(previous)}→${yuan(next)}元${rate}`;
}

function candidate(room, record, field) {
  const {episode: e, grade} = record ?? {};
  const changes = e?.changes;
  if (!Array.isArray(changes) || !changes.length || changes.length > 128 ||
      e.roomId !== undefined && e.roomId !== room.roomId ||
      e.company !== undefined && e.company !== (field === 'orders' ? 'orgbravo' : 'orgalpha') ||
      ![room.startedAt, room.endedAt].every(Number.isSafeInteger) || room.endedAt - room.startedAt > 999_999 * 1000 ||
      !changes.every((c, i) => Number.isSafeInteger(c?.at) && c.at >= (i ? changes[i - 1].at : room.startedAt) &&
        c.at < room.endedAt && ['platform', 'manual'].includes(c.source) && movement(c))) return;
  const w = Array.isArray(e.windows) && e.windows.find(row => row?.minutes === e.primary && [3, 5, 10, 20, 30].includes(e.primary));
  const cutoff = room.endedAt - 10 * minute;
  if (grade?.level === 'closing' || e.closing || e.strategy === 'closing' || e.reason?.code === 'closing' ||
      changes.at(-1).at >= cutoff || changes.some(c => c.action === 'pause') && w?.after?.through > cutoff) return 'closing';
  if (!labels.has(grade?.level) || e.strategy === 'managed') return;
  const valid = p => money(p?.spendFen) && metric(p[field]) && !(field === 'orders' ? 'payments' in p : 'orders' in p);
  const segment = p => valid(p) && Number.isSafeInteger(p.from) && Number.isSafeInteger(p.through) &&
    p.from >= room.startedAt && p.from < p.through && p.through <= room.endedAt;
  const pair = w && segment(w.before) && segment(w.after) && w.before.through <= changes[0].at &&
    w.after.from >= changes.at(-1).at && ['ready', 'interference', 'partial', 'uncertain'].includes(w.status) &&
    !e.ownerEvidence && e.complete === true && !e.ambiguousPause;
  let level = !pair || grade.level === 'path' ? 'path' : w.status !== 'ready' || w.minutes < 10 ||
    room.mature === false || e.quality !== 'comparable' ? 'watch' : grade.level;
  if (['positive', 'negative', 'neutral'].includes(level) && gradeDecision(room, e).level !== level) level = 'path';
  const during = pair && segment(w.during) && w.during.from === w.before.through && w.during.through === w.after.from;
  const points = during ? decisionCheckpoints(e, w, field).filter(valid) : [];
  const price = changes.some(c => c.action === 'bid' || c.action === 'budget');
  const risk = level === 'negative' || level === 'conflict';
  const direction = risk || level === 'positive' || level === 'neutral';
  const rank = (direction ? 16 : 0) + (pair ? 8 : 0) + (risk ? 4 : 0) + (price ? 3 : 0) + (points.length ? 2 : 0);
  return {changes, level, w, pair, during, points, rank, e};
}

function example(room, row, field, compact) {
  const {changes, level, w, pair, during, points, e} = row;
  const start = changes[0].at;
  const unit = field === 'orders' ? '单' : '次';
  const measure = field === 'orders' ? '实单' : '广告归因付费';
  const figures = p => `${yuan(p.spendFen)}元、${p[field]}${unit}`;
  const span = p => minutes(p.through - p.from) + figures(p);
  const indexes = changes.map((_, i) => i);
  const budget = changes.findIndex(c => c.action === 'budget');
  const focus = budget >= 0 ? budget : changes.findIndex(c => c.action === 'bid');
  const selected = changes.length <= (compact ? 2 : 5) ? indexes :
    [...new Set([0, Math.max(0, focus), changes.length - 1])];
  const moves = selected.map(i => (selected.length < changes.length ? `第${i + 1}笔` : '') + movement(changes[i]));
  const duration = changes.length > 1 ? `，${changes.length}笔首末相隔${Math.round((changes.at(-1).at - start) / 1000)}秒` : '';
  const group = Array.isArray(e.objects) && new Set(e.objects).size > 1 ? '，涉及多个对象' : '';
  let text = `开播后${minutes(start - room.startedAt)}${duration}${group}，${moves.join('、')}。`;
  if (changes.some(change => change.edition === 'project')) text += '项目版别待核。';
  if (!pair) {
    const reason = e.ownerEvidence ? '归属待核' : e.ambiguousPause ? '暂停原因待核' :
      w?.status === 'corrected' ? '读数已订正' : '前后读数不全';
    return text + reason + '，仅记录过程。';
  }
  const condition = w.status === 'interference' ? '同期有干扰，' : w.status === 'uncertain' ? '依据待核，' :
    w.status === 'partial' || w.minutes < 10 ? '短窗口，' : '';
  const middle = during && !compact && changes.length > 1 ? `两段之间${span(w.during)}，` : '';
  text += `整场消耗和${measure}，操作前${span(w.before)}，${middle}操作后${span(w.after)}。`;
  if (points.length) {
    const shown = compact ? points.slice(-1) : points.length <= 3 ? points : [points[0], points.at(-1)];
    text += '各时点所见的累计新增（自前段结束，不能相加）' +
      shown.map(p => `第${p.step}笔前${figures(p)}`).join('，') + '。';
  }
  return text + condition + labels.get(level) + '。';
}

export function decisionSummary(room, records, fallback) {
  const ad = room.company === 'orgalpha' || room.company === undefined && !!room.orderAnalysis;
  if (room.company !== undefined && !['orgbravo', 'orgalpha'].includes(room.company)) return '场次归属待核。';
  const field = ad ? 'payments' : 'orders';
  const candidates = (Array.isArray(records) ? records : []).map(record => candidate(room, record, field));
  const ranked = candidates.filter(row => row && row !== 'closing').sort((a, b) => b.rank - a.rank);
  const rows = [...Map.groupBy(ranked, row => row.e.id ?? row.e).values()].map(group => group[0]);
  const closing = candidates.includes('closing');
  const options = legacy(fallback, ad, closing && !rows.length);
  const note = '同期变化不能归因于任何操作或对象。';
  for (const base of options) {
    const prefix = base + (closing && !base.includes('收尾') ? closingNote : '');
    if (!rows.length && prefix && prefix.length <= limit) return prefix;
    for (const compact of [false, true]) {
      let result = prefix;
      for (const row of rows.slice(0, 2)) {
        const part = example(room, row, field, compact);
        if (result.length + part.length + note.length > limit) break;
        result += part;
      }
      if (result !== prefix) return result + note;
    }
  }
  return options.find(line => line && line.length <= limit) || '未取得可核对的投手操作记录。';
}
