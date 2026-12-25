import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {operatorStage} from './operator-reader.mjs';
import {decisionPatterns} from './decision-patterns.mjs';
import {decisionSummary} from './decision-summary.mjs';

const labels = {budget: ['减预算', '加预算'], bid: ['降价', '提价'], adjust: ['下调溢价', '上调溢价'],
  enable: ['开启', '开启'], pause: ['暂停', '暂停']};
const stage = {opening: '开场', steady: '中段', late: '尾段'};
const amount = p => (p.spendFen / 100).toFixed(2) + '元、' + (p.orders === undefined ? p.payments + '次归因付费' : p.orders + '单');
const count = p => p.orders ?? p.payments;
const eligible = ({episode: e, grade}) => grade.level !== 'closing' && e.strategy !== 'managed' &&
  e.complete && !e.ownerEvidence && !e.ambiguousPause && e.changes.every(c => c.source !== 'managed');
const priority = {negative: 5, conflict: 4, positive: 3, neutral: 2, watch: 1, path: 0};

function condition(room, record) {
  const {episode, steps} = record;
  const first = episode.changes[0];
  const action = labels[first.action]?.[Number(first.next > first.previous)];
  const before = steps[0]?.windows.at(-1);
  if (!before?.spendFen || !action || !stage[episode.stage] || first.edition === 'project') return;
  const key = JSON.stringify([room.binding, room.anchorId, room.awemeId, room.orderAnalysis?.targetCostFen,
    room.orderAnalysis?.targetCount, episode.stage, episode.strategy, action, first.edition, before.minutes, count(before) > 0]);
  return {key, before, label: stage[episode.stage] + action};
}

function precedents(samples, room, item) {
  const days = new Map();
  for (const row of samples.get(item.key) ?? []) {
    if (row.endedAt >= room.startedAt || row.availableAt >= room.startedAt || row.day === beijingDay(room.startedAt)) continue;
    const previous = days.get(row.day);
    days.set(row.day, previous && previous !== row.level ? 'mixed' : row.level);
  }
  if (!days.size) return '';
  const all = [...days.values()];
  const positive = all.filter(level => level === 'positive').length;
  const negative = all.filter(level => level === 'negative').length;
  const mixed = days.size - positive - negative;
  return '更早同户组、同阶段与首步的可比记录共' + days.size + '天，改善' + positive + '天、走弱' +
    negative + '天' + (mixed ? '、分歧' + mixed + '天' : '') + '。只供复查。';
}

function followup({episode, steps, grade}) {
  if (grade.level === 'closing' || episode.changes.some(c => c.edition === 'project')) return '';
  const first = episode.changes[0];
  const second = episode.changes.findIndex((change, i) => i > 0 && change.at > first.at && steps[i]?.windows.length);
  if (second < 0) return '';
  const next = episode.changes[second];
  const move = labels[next.action]?.[Number(next.next > next.previous)];
  const window = steps[second].windows.at(-1);
  if (!move || !window) return '';
  const delay = Math.round((next.at - first.at) / 1000);
  const correction = steps[second].recovered ? '，结算后有订正' : '';
  return '首笔后' + delay + '秒第' + (second + 1) + '笔' + move + '，该笔前约' + window.minutes +
    '分钟' + amount(window) + correction + '。区间可能重叠，不能单独归因。';
}

function check(entry, samples, focus) {
  const {room, records, holds} = entry;
  const ranked = records.filter(eligible).sort((a, b) =>
    Number(b.episode.stage === focus && priority[b.grade.level] >= 2) -
    Number(a.episode.stage === focus && priority[a.grade.level] >= 2) || priority[b.grade.level] - priority[a.grade.level] ||
    Number(b.grade.signals?.basis === 'preSettlement') - Number(a.grade.signals?.basis === 'preSettlement') ||
    Number(!!condition(room, b)) - Number(!!condition(room, a)));
  for (const record of ranked) {
    const {episode, steps, grade} = record;
    const first = episode.changes[0];
    const item = condition(room, record);
    const step = steps.findLast(row => row.cumulative);
    const start = '开播约' + Math.round((first.at - room.startedAt) / 60_000) + '分钟';
    const observation = item ? item.label + '前约' + item.before.minutes + '分钟' + amount(item.before) : '';
    const last = step && (step.step > 1 || !item) ? '第' + step.step + '笔前已回传整场累计' + amount(step.cumulative) : '';
    const restored = (item && steps[0].recovered || last && step.recovered) ?
      '按当时已到读数还原，结算有订正，仅供观察。' : '';
    const detail = [observation, last].filter(Boolean).join('，');
    if (!detail && grade.level === 'path') continue;
    const context = item ? precedents(samples, room, item) : '';
    const risk = grade.level === 'negative' || grade.level === 'conflict' ?
      '再遇同类操作，先核对回传延迟和末笔后成本。' : '';
    const hold = item?.before.minutes === 10 && holds.find(h => h.stage === episode.stage && !!count(h.before) === !!count(item.before) &&
      h.before.spendFen * 2 >= item.before.spendFen && h.before.spendFen <= 2 * item.before.spendFen);
    const check = hold ? '同场另有未见操作时段，前后各约10分钟分别为' + amount(hold.before) + '和' + amount(hold.after) +
      '，仅供对照。' : '';
    const result = grade.signals?.windows.length ? record.effects?.text : '';
    const description = start + (detail ? '，' + detail : '的操作') + '。' + grade.reason + '。' + restored;
    return [description, risk, result, followup(record), context, check];
  }
  return [];
}

function counts(records, prior) {
  const names = {enable: '开启', pause: '暂停', adjust: '调整溢价', bid: '调整出价', budget: '调整预算'};
  const groups = records.filter(r => r.episode.changes.every(change => change.source !== 'managed'));
  const changes = groups.flatMap(r => r.episode.changes);
  const counts = [...Map.groupBy(changes, c => c.action)].map(([key, rows]) => names[key] + ' ' + rows.length + ' 笔');
  const stats = groups.length ? '共 ' + groups.length + ' 组操作，' + counts.join('、') + '。' : '';
  const reservation = prior?.match(/起量预约 [^。]+。.*$/u)?.[0] ?? '';
  const caution = changes.some(c => c.action === 'pause') ? '仅凭暂停记录不能确定操作原因或效果。' : '';
  const comparable = records.filter(r => ['positive', 'negative', 'neutral', 'conflict'].includes(r.grade.level)).length;
  return stats + caution + (comparable ? '可对照 ' + comparable + ' 组。' : '') + reservation;
}

export function applyDecisionContext(history, company, reference, targets) {
  const patterns = decisionPatterns(history, company, targets);
  const focus = reference?.observedAt >= reference?.startedAt ?
    operatorStage(reference.observedAt, reference.startedAt) : null;
  const samples = new Map();
  for (const entry of history.toSorted((a, b) => a.room.endedAt - b.room.endedAt)) {
    const {room, records, availableAt} = entry;
    const visible = records.filter(row => row.grade.level === 'closing' || eligible(row));
    if (!visible.length && !entry.process?.length) continue;
    const selected = !targets || targets.has(room.roomId);
    if (selected && visible.length) room.operatorSummary = decisionSummary({...room, company}, visible, counts(records, room.operatorSummary));
    const details = selected ? check(entry, samples, focus) : [];
    if (details.length) details.splice(3, 0, patterns.get(room.roomId));
    if (selected && !reference) {
      const steps = records.flatMap(row => row.steps);
      const restored = steps.filter(row => row.recovered).length;
      const available = steps.filter(row => row.cumulative).length;
      const total = steps.length;
      if (total) details.push('共' + total + '笔，笔前累计可核' + available + '笔' +
        (restored ? '，含结算订正前还原' + restored + '笔' : '') + '。');
    }
    if (selected && entry.process?.length) details.splice(1, 0, ...entry.process);
    for (const detail of details) {
      if (!detail || room.nextCheck.length + detail.length > 390) continue;
      room.nextCheck += detail;
    }
    for (const record of visible) {
      const {level} = record.grade;
      if (level !== 'negative' && level !== 'positive') continue;
      const item = condition(room, record);
      if (!item) continue;
      const rows = samples.get(item.key) ?? [];
      rows.push({availableAt, endedAt: room.endedAt, day: beijingDay(room.startedAt), level});
      samples.set(item.key, rows);
    }
  }
}
