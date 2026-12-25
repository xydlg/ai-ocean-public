import {comparableAction} from './experience-patterns.mjs';

const totals = ({spendFen, payments, from, through}) => ({spendFen, payments, durationMs: through - from});

export function buildActionEvidence(room) {
  if (!room.mature || room.corrected) return [];
  const actions = [];
  for (const episode of room.episodes) {
    if (!episode.complete || episode.corrected || episode.ownerEvidence || episode.changes.length !== 1 ||
        room.endedAt - episode.until < 600_000) continue;
    const {action, edition, source, at, previous, next, compound} = episode.changes[0];
    if (compound || source === 'managed' || edition === 'project') continue;
    for (const window of episode.windows) {
      const {status, minutes, before, after} = window;
      if (status !== 'ready' || minutes < 10 || !comparableAction(room, episode, window)) continue;
      actions.push({at, action, edition, source, direction: next > previous ? 'increase' : 'decrease', minutes,
        before: totals(before), after: action === 'pause' ? {...totals(after), through: after.through} : totals(after)});
    }
  }
  return actions.sort((a, b) => a.at - b.at || a.minutes - b.minutes);
}
