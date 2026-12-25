import {decisionProcess} from './decision-steps.mjs';
import {operatorStage} from './operator-reader.mjs';
import {adReadings, comparison, intersects, validAdRoom, validInterval} from './operator-window-ad.mjs';

const minute = 60_000;
const span = 10 * minute;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const booked = value => metric(value) && value > 0 && value < 1_000_000_000_000;
const same = (a, b) => a?.at === b.at && a.until === b.until;
const inside = (row, room) => validInterval(row) && row.at >= room.startedAt && row.until <= room.endedAt &&
  row.at % 1000 === 0 && row.until === row.at + 1000;

function entries(room, source) {
  const {reservations = [], blocks = []} = source.sequenceMeta;
  if (!Array.isArray(reservations) || !Array.isArray(blocks) || reservations.length > 4096 ||
      blocks.length > 4096 || !reservations.every(r => inside(r, room) && booked(r.fen))) return [];
  const rows = reservations.map(({at, until, fen}) => ({at, until, fen}));
  for (const [i, block] of blocks.entries()) {
    const link = block?.boost;
    if (!link || !inside(block, room) || !same(source.interference[i], block) ||
        Object.hasOwn(source.interference[i], 'requestHash')) continue;
    const {at, until} = block;
    if (link.cancel) {
      rows.push({at, until, cancel: true, plan: link.plan, fen: link.fen});
    } else if (same(rows[link.index], block)) {
      Object.assign(rows[link.index], {block: i, actor: link.actor, plan: link.plan});
    }
  }
  // 旧日志只记录了预约时刻。逐笔抵扣对应的干扰标记，保留同秒的其他操作。
  if (!blocks.some(b => b?.boost)) {
    const used = new Set();
    for (const row of rows) {
      const i = source.interference.findIndex((b, i) => !used.has(i) && same(b, row) &&
        !Object.hasOwn(b, 'requestHash') && (!blocks.length || blocks[i]?.type === 'other' && same(blocks[i], b)));
      if (i < 0) continue;
      row.block = i;
      used.add(i);
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}

function groupBookings(rows, room) {
  const groups = [], pending = new Map();
  let group;
  for (const row of rows) {
    const {at, until, fen, plan} = row;
    if (row.cancel) {
      group = null;
      const matches = pending.get(plan)?.filter(r => !r.cancelledAt && r.until <= at && (fen === null || r.fen === fen));
      if (matches?.length === 1) matches[0].cancelledAt = at;
      else groups.push({at, until, reservations: [], blocks: new Set()});
      continue;
    }
    if (!group || group.actor !== row.actor || at - group.reservations.at(-1).at > 90_000 || at - group.at > 5 * minute) {
      group = {at, until, actor: row.actor, reservations: [], blocks: new Set()};
      groups.push(group);
    }
    group.until = until;
    if (row.block !== undefined) group.blocks.add(row.block);
    const item = {at, until, fen};
    group.reservations.push(item);
    if (plan !== undefined) {
      if (!pending.has(plan)) pending.set(plan, []);
      pending.get(plan).push(item);
    }
  }
  return groups.map(({at, until, reservations, blocks}) => ({at, until, blocks,
    stage: operatorStage(at, room.startedAt), count: reservations.length, reservations,
    reservedFen: reservations.reduce((sum, row) => sum + row.fen, 0)}));
}

function samples(room, facts, groups, at) {
  const readings = adReadings(room, facts.filter(row => row.status !== 'PAUSE'));
  const points = readings.runs[0].points;
  const changes = groups.flatMap(g => g.reservations);
  const steps = decisionProcess({room, episode: {changes}, facts, at});
  for (const [i, row] of changes.entries()) {
    const step = steps[i];
    if (!step || step.at !== row.at) continue;
    row.status = step.status;
    row.basis = step.basis;
    row.cumulative = step.cumulative;
    row.windows = step.windows;
  }
  const windows = groups.map(group => comparison(group, room, points, span));
  return {readings, windows};
}

export function boostReview({room, source, facts, sequences, at}) {
  if (room && room.evidenceAt === undefined && room.availableAt === undefined) {
    room = {...room, evidenceAt: room.observedAt};
  }
  if (!source?.sequenceMeta || !Array.isArray(source.events) || !Array.isArray(source.interference) ||
      source.events.length + source.interference.length > 4096 || !validAdRoom(room, at) ||
      room.identified === false || room.complete === false || room.availableAt > at || room.observedAt > at ||
      source.availableAt !== undefined && (!metric(source.availableAt) || source.availableAt < room.endedAt ||
        source.availableAt > at)) return [];
  const rows = entries(room, source);
  if (!rows.length) return [];
  const groups = groupBookings(rows, room);
  const controls = sequences ?? [];
  const interruptions = room.interruptions ?? [];
  const complete = source.complete === true && !source.ownerEvidence && !source.sequenceMeta.inferredReservations &&
    Array.isArray(controls) && Array.isArray(interruptions) &&
    [source.events, source.interference, controls, interruptions].every(list => list.every(validInterval));
  const live = Array.isArray(facts) ? facts.filter(p => p && p.evidenceAt < room.endedAt) : [];
  const {readings, windows} = samples(room, live, groups, at);
  const boundary = room.operatorCorrectionFrom;
  const correction = boundary === undefined ? readings.correctionFrom :
    metric(boundary) && boundary <= room.endedAt ? Math.min(readings.correctionFrom, boundary) : 0;
  const reliable = readings.windowReliable && live.every(p => !p.partial && !p.incomplete && p.complete !== false &&
    (!p.revisedAt || p.corrected) && (p.status === 'PAUSE' ||
      (p.status === undefined || p.status === 'LIVING') && (room.accountIds.length === 1 || p.firstAt !== undefined)));
  const blocked = complete ? [...source.events, ...interruptions, ...controls] : [];
  for (const [i, p] of live.entries()) {
    if (p.status === 'PAUSE') blocked.push({at: p.observedAt, until: live[i + 1]?.through ?? room.endedAt});
  }
  return groups.map(({blocks, ...group}, index) => {
    const result = {...group, before: null, during: null, after: null};
    const sample = windows[index];
    if (!group.count) return {...result, status: 'unmatched'};
    if (group.reservations.some(row => row.cancelledAt)) return {...result, status: 'cancelled'};
    if (!complete || blocks.size !== group.count) return {...result, status: 'uncertain'};
    if (!live.length) return {...result, status: 'missing'};
    if (sample.until >= correction) return {...result, status: 'corrected'};
    if (group.until > room.endedAt - span || controls.some(c => (c.closing || c.strategy === 'closing' ||
        c.reason?.code === 'closing') && intersects(c, sample))) return {...result, status: 'closing'};
    if (!reliable) return {...result, status: 'uncertain'};
    if (sample.late || readings.gaps.some(gap => intersects(gap, sample))) return {...result, status: 'gap'};
    const {before, during, after} = sample;
    const pair = {...result, before, during, after};
    if (blocked.some(b => intersects(b, sample)) ||
        source.interference.some((b, i) => !blocks.has(i) && intersects(b, sample)) ||
        windows.some((other, i) => groups[i].count && other !== sample && intersects(other, sample))) {
      return {...pair, status: 'interference'};
    }
    if (!before || !after || after.through - after.from < span) return {...pair, status: 'missing'};
    return {...pair, status: 'observed'};
  });
}

const reasons = new Map([
  ['missing', '前后采样不足'], ['gap', '采样中断或延迟'], ['interference', '同期有其他操作或干扰'],
  ['corrected', '读数有订正'], ['closing', '涉及下播收尾'], ['uncertain', '依据待核'],
  ['cancelled', '有预约已取消'], ['unmatched', '取消记录未能匹配预约']
]);
const yuan = n => (n / 100).toFixed(2).replace(/\.00$/u, '');
const segment = part => part && metric(part.from) && metric(part.through) &&
  part.through - part.from >= span && part.through - part.from <= span + 2 * minute &&
  metric(part.spendFen) && part.spendFen < 100_000_000 && metric(part.payments) && part.payments < 1_000_000;
const amounts = part => '约' + Math.round((part.through - part.from) / minute) + '分钟消耗' +
  yuan(part.spendFen) + '元、归因付费' + part.payments + '次';

export function boostSummary(rows, bookings) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 4096) return '';
  let count = 0, total = 0;
  const notes = new Set();
  for (const row of rows) {
    if (!Array.isArray(row?.reservations) || row.count !== row.reservations.length ||
        !row.reservations.every(r => booked(r?.fen)) ||
        row.reservedFen !== row.reservations.reduce((sum, r) => sum + r.fen, 0)) return '';
    count += row.count;
    total += row.reservedFen;
    if (row.reservations.some(item => item.cancelledAt)) notes.add(reasons.get('cancelled'));
    else if (row.status !== 'observed') notes.add(reasons.get(row.status) ?? '依据待核');
  }
  if (!count) return '有起量预约取消记录，未能匹配新增预约，仅记录过程。';
  if (count > 4096) return '';
  if (!notes.size && bookings !== undefined) {
    const items = rows.flatMap(row => row.reservations);
    if (bookings.length !== count || bookings.some((item, i) => item.status !== 'observed' ||
        !same(item, items[i]) || item.fen !== items[i].fen)) notes.add(reasons.get('uncertain'));
  }
  const amount = total < 100_000_000 ? '，原预约合计' + yuan(total) + '元' : '';
  const prefix = '起量预约 ' + count + ' 笔' + amount + '，预约额度不计入加预算或实际消耗。';
  if (notes.size) return prefix + [...notes].slice(0, 3).join('、') + '，仅记录过程。';
  const {before, after, at, until} = rows[0];
  if (rows.length === 1 && segment(before) && segment(after) && validInterval(rows[0]) &&
      before.through <= at && until <= after.from) {
    const detail = prefix + '按整场数据，预约前' + amounts(before) + '，后' + amounts(after) + '，仅作同期观察。';
    if (detail.length <= 100) return detail;
  }
  return prefix + '仅作同期观察，不判断效果。';
}
