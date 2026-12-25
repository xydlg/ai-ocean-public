import {comparableAction} from './experience-patterns.mjs';
import {historicalActionWindows} from './learning-operator-windows.mjs';

const totals = ({spendFen, orders, durationMs}) => ({spendFen, orders, durationMs});

export function buildActionEvidence({room, source, facts, complete, at}) {
  if (room?.source !== 'archive' || room.status !== 'END' || room.complete !== true || room.mature !== true ||
      complete !== true || source?.complete !== true || !source.events?.length) return [];
  const windows = historicalActionWindows({...source, session: room, facts, complete, at});
  const comparable = windows.filter(row => comparableAction(room, row, row));
  return comparable.map(({at, action, edition, source, minutes, previous, next, before, after}) => ({
    at, action, edition, source, direction: next > previous ? 'increase' : 'decrease', minutes,
    before: totals(before), after: action === 'pause' ? {...totals(after), through: after.through} : totals(after),
  })).sort((a, b) => a.at - b.at || a.minutes - b.minutes);
}
