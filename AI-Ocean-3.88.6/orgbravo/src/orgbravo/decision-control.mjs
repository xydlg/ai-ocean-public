import {localChange} from './decision-local.mjs';
import {applyClosing} from './operator-closing.mjs';

const minute = 60_000;
const metric = n => Number.isSafeInteger(n) && n >= 0;
const duration = part => part.through - part.from;
const actions = {bid: '降价', budget: '减预算', adjust: '下调溢价'};

function movement(change) {
  if (!['platform', 'manual'].includes(change.source)) return;
  const project = change.edition === 'marketingProject';
  if (project ? change.source !== 'platform' || change.compound : !localChange(change)) return;
  const {action, previous, next} = change;
  if (action === 'enable') return previous === false && next === true ? '启用' : null;
  if (action === 'pause') return previous === true && next === false ? '暂停' : null;
  if (!['bid', 'budget', 'adjust'].includes(action) || !metric(previous) || !metric(next) || !next || next >= previous ||
      action === 'adjust' && (change.edition !== 'task' || previous > 99)) return;
  return actions[action];
}

function groupTitle(changes, moves) {
  const distinct = [...new Set(moves.flatMap((move, i) => changes[i].compound ? [move, actions.adjust] : [move]))];
  if (moves.length === 1) return distinct.length === 1 ? '单独' + moves[0] : distinct.join('并');
  if (distinct.length > 1) return distinct.join('、') + '组合';
  return moves[0] === '暂停' ? '组合暂停' : '多次' + moves[0];
}

function reopened(room, episode, source) {
  const {changes, objects} = episode;
  const pauses = changes.filter(c => c.action === 'pause');
  if (!pauses.length) return false;
  if (objects?.length === changes.length && changes.some((c, i) => c.action === 'enable' && metric(objects[i]) &&
      objects[i] > 0 && changes.some((p, j) => p.action === 'pause' && p.at < c.at &&
        p.edition === c.edition && objects[i] === objects[j]))) return true;
  if (!source?.complete || !Array.isArray(source.events)) return false;
  const events = source.events.filter(e => e?.roomId === room.roomId && room.accountIds?.includes(e.accountId) &&
    e.targetId && metric(e.at) && e.at >= episode.at && e.at < room.endedAt);
  const matches = events.filter(e => e.action === 'pause' && e.previous === true && e.next === false &&
    pauses.some(p => p.at === e.at && p.edition === e.edition && p.source === e.source));
  if (matches.length !== pauses.length || new Set(matches.map(e => e.accountId)).size !== 1) return false;
  return events.some(e => e.action === 'enable' && e.at >= episode.until &&
    e.previous === false && e.next === true && matches.some(p => p.accountId === e.accountId &&
      p.edition === e.edition && p.targetId === e.targetId));
}

function comparable(row, room, episode, key) {
  if (row?.status !== 'ready' || ![10, 20, 30].includes(row.minutes)) return false;
  const {before, during, after} = row;
  const span = row.minutes * minute;
  const other = key === 'orders' ? 'payments' : 'orders';
  if (![before, during, after].every(p => p && metric(p.from) && metric(p.through) && duration(p) > 0 &&
      metric(p.spendFen) && metric(p[key]) && !(other in p))) return false;
  return [before, after].every(p => duration(p) >= span && duration(p) <= span + 2 * minute) &&
    before.from >= room.startedAt && before.through === during.from && during.through === after.from &&
    before.through <= episode.at && episode.at - before.through <= 2 * minute &&
    after.from >= episode.until && after.from - episode.until <= 2 * minute &&
    after.through <= room.endedAt - 10 * minute && !(after.through >= room.operatorCorrectionFrom) &&
    !(room.interruptions ?? []).some(b => b.at < after.through && b.until > before.from);
}

function speed({before, after}) {
  if (!before.spendFen) return 'uncertain';
  if (!after.spendFen) return 'stopped';
  const left = BigInt(before.spendFen) * BigInt(duration(after));
  const right = BigInt(after.spendFen) * BigInt(duration(before));
  return right * 10n < left * 9n ? 'slower' : right * 10n > left * 11n ? 'faster' : 'steady';
}

function describe(title, row, key, longer, conflict) {
  const {before, during, after, minutes} = row;
  const level = speed(row);
  const label = key === 'orders' ? '企业乙实单' : '广告归因付费';
  const unit = key === 'orders' ? '单' : '次';
  const count = n => n > 999999 ? '至少100万' : n;
  const counts = !before[key] && !after[key] ? '前后均无' + label :
    label + '由' + count(before[key]) + unit + '变为' + count(after[key]) + unit;
  const middle = during[key] ? '，操作期间记录' + count(during[key]) + unit : '';
  const pace = {slower: '下降', faster: '上升', steady: '基本持平', stopped: '降至零', uncertain: '缺少消耗基准'};
  const yuan = p => (p.spendFen * minute / duration(p) / 100).toFixed(2);
  const from = yuan(before), to = yuan(after);
  const transition = level === 'slower' ? '降至' : level === 'faster' ? '升至' : '变为';
  const rates = '每分钟消耗从' + from + '元' + transition + to + '元' + (level === 'steady' ? '，基本持平' : '');
  const brief = level === 'uncertain' ? '前段无消耗' : '耗速' + pace[level];
  const continued = longer.some(w => w.after.from === after.from && w.after.spendFen > after.spendFen);
  const spend = !after.spendFen ? '未见消耗' : continued ? '仍有消耗，有继续投放迹象' : '仍有消耗';
  const head = title + '后整场' + spend + '。前后各约' + minutes + '分钟，';
  const risk = before[key] && !after[key];
  const note = conflict ? '各窗有分歧' : risk ? '需复查转化减少风险' : level === 'slower' ? '仅为控耗线索' : '止损效果未定';
  const tail = '，' + counts + middle + '。' + note + '，不另计票，不能归因到单个计划。';
  const detailed = head + rates + tail;
  const compact = head + brief + tail;
  const text = detailed.length > 100 || /\d{7}/u.test(rates) || from === '0.00' || to === '0.00' || from === to ?
    compact : detailed;
  return {level: conflict ? 'uncertain' : level, text: text.length <= 100 ? text : head + brief + '，' +
    label + (after[key] ? '仍有记录' : '为零') + '。' + note + '，不另计票，不能归因到单个计划。'};
}

export function controlReview({room, episode, grade, steps, facts, source}) {
  if (!room || !episode || room.status !== 'END' || !metric(room.startedAt) || !metric(room.endedAt) ||
      room.mature !== true || room.settled === false || room.complete === false || room.identified === false || room.demo ||
      room.partial || room.incomplete || room.ordersPartial || room.conflict || room.overlap || room.mixed ||
      room.corrected || room.receiptCorrected || room.reportRegressed || room.adConflict || room.adEligible === false ||
      episode.roomId !== undefined && episode.roomId !== room.roomId || episode.corrected || episode.complete !== true ||
      episode.ownerEvidence !== undefined || source?.complete === false || source?.ownerEvidence !== undefined ||
      episode.closing || episode.reason?.code === 'closing' || grade?.level === 'closing' ||
      !['control', 'recover', 'mixed'].includes(episode.strategy)) return null;
  const company = room.company ?? (room.source === 'archive' ? 'orgbravo' : undefined);
  const ad = company === 'orgalpha';
  const key = ad ? 'payments' : 'orders';
  if (episode.company !== undefined && episode.company !== company ||
      (ad ? room.paired || room.orderAnalysis?.source !== 'ad' || room.orderAnalysis.scope !== 'room' :
        company !== 'orgbravo' || room.orderAnalysis)) return null;
  const {changes, windows, primary, at, until} = episode;
  if (!Array.isArray(changes) || !changes.length || !metric(at) || !metric(until) || changes[0]?.at !== at ||
      at < room.startedAt || !changes.every((c, i) => metric(c?.at) && c.at >= (i ? changes[i - 1].at : at) &&
        c.at < until && c.source === changes[0].source) || until > room.endedAt - 10 * minute ||
      !Array.isArray(windows) || windows.some(w => !w || w.status === 'corrected') ||
      new Set(windows.map(w => w.minutes)).size !== windows.length) return null;
  const moves = changes.map(movement);
  if (moves.some(m => !m)) return null;
  const paused = moves.every(m => m === '暂停');
  if (paused && applyClosing({room, source, facts, sequences: [episode]}).sequences[0].closing) return null;
  if (reopened(room, episode, source)) {
    return {level: 'reopened', text: '暂停后同一对象在本场重新启用。止损效果未定，不另计票，不能把整场变化归因到单个计划。'};
  }
  const main = windows.find(w => w.minutes === primary);
  if (episode.strategy !== 'control' || moves.includes('启用') || episode.quality !== 'comparable' ||
      !comparable(main, room, episode, key) || steps?.some((s, i) => s?.metric !== key || s.at !== changes[i]?.at ||
        s.status === 'corrected' || s.status === 'interrupted' || s.cumulative?.evidenceAt > s.at)) return null;
  const longer = windows.filter(w => w.minutes > primary && comparable(w, room, episode, key));
  const opposite = {slower: 'faster', faster: 'slower'}[speed(main)];
  const conflict = grade?.level === 'conflict' || longer.some(w => speed(w) === opposite);
  return describe(groupTitle(changes, moves), main, key, longer, conflict);
}
