import {hasFields} from './client-validation.mjs';

const minute = 60_000;
const strategies = ['scale', 'control', 'switch', 'recover', 'rollback', 'test', 'mixed', 'closing', 'managed'];
const metric = n => Number.isSafeInteger(n) && n >= 0;
export const sequenceFields = ['strategy', 'risk', 'outcome', 'objects', 'linked', 'created'];
export const strategyFields = ['strategy', 'adverse', 'favorable'];

export function validDuring({before, during, after}) {
  if (!before || !after) return during === null;
  return hasFields(during, ['from', 'through', 'spendFen', 'payments'], []) &&
    during.from === before.through && during.through === after.from && during.from < during.through &&
    metric(during.spendFen) && metric(during.payments) &&
    metric(before.spendFen + during.spendFen + after.spendFen) &&
    metric(before.payments + during.payments + after.payments);
}

export function validStrategy(row) {
  const {favorable, adverse, strategy, episodes, observed, support, against} = row;
  if (!strategies.includes(strategy) || !metric(favorable) || !metric(adverse) ||
      favorable + adverse > episodes || favorable < support || adverse < against ||
      favorable + adverse < episodes - observed) return false;
  return !['managed', 'closing'].includes(strategy) || observed === episodes && !favorable && !adverse;
}

function validCheckpoints(row) {
  const {checkpoints, changes, windows, primary} = row;
  const window = windows.find(item => item.minutes === primary);
  if (!Array.isArray(checkpoints) || !checkpoints.length || checkpoints.length >= changes.length ||
      !row.complete || !window?.during || window.status === 'corrected') return false;
  let prior = {step: 1, through: row.at - 1, spendFen: 0, payments: 0};
  for (const point of checkpoints) {
    if (!hasFields(point, ['step', 'through', 'spendFen', 'payments'], [])) return false;
    const {step, through, spendFen, payments} = point;
    if (!metric(step) || step <= prior.step || step > changes.length || !metric(through) ||
        through <= prior.through || through > changes[step - 1].at || changes[step - 1].at - through > 2 * minute ||
        !metric(spendFen) || spendFen < prior.spendFen || spendFen > window.during.spendFen ||
        !metric(payments) || payments < prior.payments || payments > window.during.payments) return false;
    prior = point;
  }
  return true;
}

export function validSequence(row, room) {
  const {changes, objects, linked, created, risk, outcome, strategy, quality} = row;
  if (!strategies.includes(strategy) || !['neutral', 'favorable', 'adverse'].includes(risk) ||
      !['observed', 'support', 'against'].includes(outcome) ||
      !metric(linked) || !metric(created) || linked + created > 4096 ||
      !Array.isArray(objects) || objects.length !== changes.length ||
      !objects.every(n => metric(n) && n >= 1 && n <= 128)) return false;
  if (Object.hasOwn(row, 'checkpoints') && !validCheckpoints(row)) return false;
  const editions = new Map();
  let previous = row.at;
  for (const [i, change] of changes.entries()) {
    if (change.source !== changes[0].source || change.at < previous ||
        change.at - previous > 15 * minute || change.at - row.at > 45 * minute ||
        editions.has(objects[i]) && editions.get(objects[i]) !== change.edition) return false;
    editions.set(objects[i], change.edition);
    previous = change.at;
  }
  const managed = changes[0].source === 'managed';
  const closing = room.endedAt - previous <= 10 * minute;
  if (row.reason?.code === 'closing' && strategy !== 'closing') return false;
  if (managed && !['managed', 'closing'].includes(strategy) || !managed && strategy === 'managed' ||
      closing && !managed && strategy !== 'closing') return false;
  if (managed || closing || !row.complete || quality === 'incomplete' || ['managed', 'closing'].includes(strategy)) {
    return risk === 'neutral' && outcome === 'observed';
  }
  const window = row.windows.find(w => w.minutes === row.primary);
  if (risk !== 'neutral' && (!window?.before || !window?.after || window.status === 'corrected')) return false;
  if (outcome === 'observed') return true;
  return quality === 'comparable' && window?.status === 'ready' && window.minutes >= 10 &&
    risk === (outcome === 'support' ? 'favorable' : 'adverse');
}
