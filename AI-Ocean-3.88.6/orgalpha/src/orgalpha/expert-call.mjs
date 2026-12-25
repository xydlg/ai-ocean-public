import {randomBytes} from 'node:crypto';
import {copyExpertImpact, expertRecorder} from './expert-audit.mjs';
import {expertResult} from './expert-use.mjs';

const proofKey = Symbol.for('ai-ocean.expert-proof');
const phases = {hold: 'returned', verified: 'returned', unconfirmed: 'failed'};

export function createExpertCall({kind, roomId, ticket, history, clock}) {
  const record = expertRecorder();
  const control = ticket?.control;
  let reason = control ? 'control' : ticket?.expertExclusion ?? (history === false ? 'history_off' : 'not_eligible');
  let model = 'not_sent', blocked = false, finished = false;
  let usage = null, proof, action, impact;

  function select(view, candidate, selected) {
    if (selected) {
      reason = 'referenced';
      usage = expertResult({}, selected).usage;
    } else if (candidate) reason = 'reference_changed';
    else if (reason === 'not_eligible' && !view?.health?.expert?.items?.length) reason = 'no_catalog';
  }

  function returned(raw) {
    if (model === 'returned') return;
    model = 'returned';
    try { proof = raw && Object.getOwnPropertyDescriptor(raw, proofKey)?.value; }
    catch { proof = undefined; }
  }

  function finish(phase, at, details) {
    if (finished || phase === 'decided') return;
    finished = true;
    try {
      const stopped = blocked || phase === 'skipped' && model === 'returned';
      record({kind, roomId, round: randomBytes(8).toString('hex'), at: at ?? clock?.(), model, reason,
        phase: phases[phase] ?? phase, action: details.action ?? action, requestId: details.requestId,
        outcome: stopped ? 'blocked' : details.outcome, usage: usage && proof ? {...usage, proof} : usage,
        ...(impact && {impact})});
    } catch {
      // 本机审计异常不影响原有模型、授权或回执处理。
    }
  }

  return {
    select, returned, finish,
    noMatch() { reason = 'no_match'; },
    unchanged() { reason = 'unchanged'; },
    request() { model = 'failed'; },
    feedback(data) { if (data) usage = data; },
    propose(value) { action = value; },
    impact(value) { if (!finished && kind === 'managed') impact = copyExpertImpact(value); },
    block() { blocked = true; },
    changed() { reason = 'reference_changed'; blocked = true; },
    denied() { model = 'not_sent'; blocked = true; },
  };
}

export function analysisCall(evidence, ticket) {
  const context = evidence.operatorContext?.();
  const roomId = evidence.learningRoom?.()?.roomId ?? context?.scope?.room?.roomId;
  const audit = createExpertCall({kind: 'analysis', roomId, ticket, history: context?.consent?.history,
    clock: evidence.reviewClock ?? context?.clock});
  audit.select(evidence.reviewState?.() ?? context?.scope?.state, evidence.expert, evidence.expert);
  return audit;
}

export function finishAnalysis(audit, phase) {
  audit.finish(phase, undefined, {action: 'observe'});
}
