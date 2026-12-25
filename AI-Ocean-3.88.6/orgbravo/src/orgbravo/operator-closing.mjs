const minute = 60_000;
const pause = change => change.action === 'pause' && change.source !== 'managed';
const lastAt = row => row.changes.at(-1).at;
const duration = part => part.through - part.from;
const count = part => part.orders ?? part.payments;
const rate = part => part.spendFen / duration(part);

function spending(room, facts) {
  const points = new Map();
  let interrupted = Math.max(0, ...(room.interruptions ?? []).map(block => block.until));
  for (const fact of facts ?? []) {
    if (fact.evidenceAt > room.evidenceAt) continue;
    if (fact.roomId && (fact.roomId !== room.roomId || fact.binding !== room.binding ||
        fact.startedAt !== room.startedAt)) continue;
    const point = fact.paired ?? fact;
    if (fact.corrected || fact.reportRegressed || fact.status === 'PAUSE') {
      interrupted = Math.max(interrupted, fact.observedAt ?? point.through);
    }
    if (point.through <= room.endedAt && Number.isSafeInteger(point.spendFen)) {
      points.set(point.through, point.spendFen);
    }
  }
  const total = room.paired ?? room.orderAnalysis;
  if (total?.through === room.endedAt && Number.isSafeInteger(total.spendFen)) {
    points.set(total.through, total.spendFen);
  }
  return {points, interrupted};
}

function sustained(row, {points, interrupted}, endedAt, multiple) {
  const window = row.windows.find(w => w.minutes === 10 && w.before && w.after) ??
    row.windows.find(w => w.minutes === row.primary);
  if (!window?.before?.spendFen || !window.after || window.minutes < 5 ||
      !['ready', 'interference', 'partial'].includes(window.status)) return false;
  const {before, after} = window;
  const pace = rate(before);
  if (interrupted >= before.from || rate(after) > pace * (multiple ? 0.25 : 0.1)) return false;

  // 同一起点的累计窗口可复核旧快照。新场次同时检查中途恢复和结算尾差。
  const samples = new Map([[after.from, 0]]);
  for (const w of row.windows) {
    if (w.status !== 'corrected' && w.after?.from === after.from) samples.set(w.after.through, w.after.spendFen);
  }
  const origin = points.get(after.from);
  if (origin !== undefined) {
    for (const [at, fen] of points) if (at > after.from) samples.set(at, fen - origin);
  }
  const ordered = [...samples].sort(([a], [b]) => a - b);
  const [end, total] = ordered.at(-1);
  if (end < endedAt - 5 * minute || end - after.from < 5 * minute) return false;
  const settled = ordered.find(([at]) => at >= after.from + 3 * minute);
  if (total && (!settled || end - settled[0] < 3 * minute ||
      total - settled[1] > pace * 0.1 * (end - settled[0]))) return false;
  let left = 0;
  for (const [i, [at, fen]] of ordered.entries()) {
    if (i && (fen < ordered[i - 1][1] || at - ordered[i - 1][0] > 12 * minute)) return false;
    while (ordered[left + 1]?.[0] <= at - 3 * minute) left++;
    const [from, spent] = ordered[left];
    if (from >= after.from + 3 * minute && fen - spent > pace * 0.25 * (at - from)) return false;
  }
  return true;
}

function ambiguous(row, endedAt) {
  const window = row.windows.find(w => w.minutes === row.primary);
  if (!window?.before?.spendFen || !window.after?.spendFen || !row.complete || row.corrected) return true;
  return window.after.through > endedAt - 10 * minute || !count(window.before) && !count(window.after);
}

export function applyClosing({room, source, facts = room.facts, sequences = [], episodes = []}) {
  const rows = [...sequences, ...episodes];
  if (!rows.length || !room.endedAt || room.status && room.status !== 'END') return {sequences, episodes};
  const events = source?.events ?? (sequences.length ? sequences : episodes).flatMap(row => row.changes);
  const lastAdjustment = Math.max(0, ...events.filter(event => !pause(event)).map(event => event.at));
  const finalPause = Math.max(0, ...events.filter(pause).map(event => event.at));
  const pauses = rows.filter(row => row.changes.every(pause));
  const closing = new Set();
  let history;
  for (const row of pauses) {
    const last = lastAt(row);
    const remaining = room.endedAt - last;
    if (remaining <= 10 * minute || remaining > 45 * minute || row.at <= lastAdjustment ||
        !row.complete || row.corrected || room.corrected || source?.complete === false ||
        source?.interference?.some(block => block.until > row.at)) continue;
    const followed = finalPause > last && room.endedAt - finalPause <= 10 * minute;
    if (remaining > 30 * minute && !followed) continue;
    const burst = events.filter(event => pause(event) && Math.abs(event.at - last) <= 90_000);
    const objects = new Set(burst.map(event => [event.accountId, event.edition, event.targetId].join('/')));
    const multiple = followed || objects.size > 1 || new Set(row.objects).size > 1 || burst.length >= 3;
    history ??= spending(room, facts);
    if (!sustained(row, history, room.endedAt, multiple)) continue;
    for (const change of row.changes) closing.add(change.at);
  }

  function mark(row, sequence) {
    const pure = row.changes.every(pause);
    const close = row.reason?.code === 'closing' || row.strategy === 'closing' ||
      row.changes[0].source !== 'managed' && room.endedAt - lastAt(row) <= 10 * minute ||
      pure && row.changes.every(change => closing.has(change.at));
    if (!close && (!pure || !ambiguous(row, room.endedAt))) return row;
    const {ambiguousPause, ...original} = row;
    const marked = close ? {...original, closing: true} : {...original, ambiguousPause: true};
    if (!sequence) return marked;
    return {...marked, strategy: close ? 'closing' : row.strategy, outcome: 'observed', risk: 'neutral'};
  }
  return {sequences: sequences.map(row => mark(row, true)), episodes: episodes.map(row => mark(row, false))};
}
