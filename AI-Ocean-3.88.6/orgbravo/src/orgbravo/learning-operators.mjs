import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {averageFen, yuan} from './advice.mjs';
import {pointContext, sameLearningContext, validGoal} from './learning-evidence.mjs';
import {goalSnapshot} from './learning-target.mjs';
import {windowReasons} from './learning-target-window.mjs';
import {operatorWindows, validOperatorEvidence} from './learning-operator-windows.mjs';
import {changeText, matchCondition, sampleStance} from './learning-policy.mjs';
import {comparableScope} from './directory-coverage.mjs';
import {hasFields, isAccountList, isFingerprint} from './server-config.mjs';

const minute = 60_000;
const fields = ['roomId', 'learningKey', 'startedAt', 'endedAt', 'sessionSpendFen', 'orderCount'];
const ready = row => row.status === 'ready';
const changed = (row, session) => fields.some(key => row[key] !== session[key]);
const stamp = session => [session.startedAt, session.endedAt, session.sessionSpendFen, session.orderCount,
  session.mature, session.revision];
const sameInterval = (row, session) => row?.binding === session.binding &&
  row.receipt?.[0] === session.startedAt && row.receipt[1] === session.endedAt;
const sameReceipt = (row, session) => row?.binding === session.binding && isDeepStrictEqual(row.receipt, stamp(session));

function directionKey(row) {
  return JSON.stringify([row.accountId, row.edition, row.action, row.stage, row.next > row.previous]);
}

function movement({before, after}) {
  if (!after.orders && after.spendFen) return 'zero';
  if (!before.orders || !after.orders || !before.spendFen || !after.spendFen) return 'unknown';
  const difference = BigInt(after.spendFen) * BigInt(before.orders) - BigInt(before.spendFen) * BigInt(after.orders);
  return difference < 0n ? 'lower' : difference > 0n ? 'higher' : 'equal';
}

function outcomeSummary(operatorId, matching) {
  const totals = {lower: 0, higher: 0, equal: 0, zero: 0, unknown: 0};
  const outcomes = new Set(), examples = [];
  for (const example of matching) {
    totals[example.result]++;
    if (!outcomes.has(example.result) && examples.length < 4) examples.push(example);
    outcomes.add(example.result);
  }
  for (const row of matching) {
    if (examples.length === 4) break;
    if (!examples.includes(row)) examples.push(row);
  }
  examples.sort((a, b) => b.at - a.at);
  return {operatorId, matched: matching.length, ...totals, examples};
}

function comparableLabels(row, session, annotations) {
  const allowed = tag => !tag.manual && tag.product === session.product && tag.promotion === session.promotion;
  const first = annotations.find(tag => tag.updatedAt <= row.before.from);
  if (first && !allowed(first)) return false;
  return !annotations.some(tag => tag.updatedAt > row.before.from && tag.updatedAt <= row.after.through && !allowed(tag));
}

function validRoom(data, session, at) {
  if (!hasFields(data, [...fields, 'accountIds', 'complete', 'windows', 'interference'], ['uncertain']) ||
      Object.hasOwn(data, 'uncertain') && (data.uncertain !== true || data.complete) || changed(data, session) ||
      !isAccountList(data.accountIds) || !isDeepStrictEqual(data.accountIds.toSorted(), session.accountIds)) return false;
  const {windows, complete, interference} = data;
  return validOperatorEvidence({windows, complete, interference}, session, at);
}

function sameSegment(a, b) {
  if (!a || !b || a.from !== b.from || a.through !== b.through) return true;
  return a.spendFen === b.spendFen && a.orders === b.orders;
}

function consistent(a, b) {
  if (!sameSegment(a.before, b.before) || !sameSegment(a.after, b.after)) return false;
  if (a.through === null || b.through === null) return true;
  if (a.through === b.through) return a.spendFen === b.spendFen && a.orders === b.orders;
  const [earlier, later] = a.through < b.through ? [a, b] : [b, a];
  return earlier.spendFen <= later.spendFen && earlier.orders <= later.orders;
}

function fillLocal(store, session, data, at) {
  const {windows, interference, complete} = data;
  if (!complete || !session.mature || session.corrected || !windows.length) return windows;
  const facts = store.list('session', {roomId: session.roomId, versions: true}).filter(row => row.binding === session.binding);
  if (facts.length < 4) return windows;
  const local = operatorWindows({session, facts, events: windows, interference, complete, at});
  const observed = new Map(windows.map(row => [row.id, row]));
  if (local.some(row => !consistent(observed.get(row.id), row))) return null;
  const combined = local.map(row => {
    const original = observed.get(row.id);
    if (original.status === 'confounded') return original;
    if (row.status === 'confounded') return row;
    if (original.before && original.after ||
        original.before && !isDeepStrictEqual(original.before, row.before) ||
        original.after && !isDeepStrictEqual(original.after, row.after)) return original;
    return ready(row) ? row : original;
  });
  return combined.length === windows.length &&
    validOperatorEvidence({windows: combined, complete, interference}, session, at) ? combined : windows;
}

export function createOperatorLog({store, now, resolve, allowed, reconcile}) {
  const checked = new Map();
  function eligible(session, cutoff) {
    return session?.identified && session.complete && session.status === 'END' && isFingerprint(session.learningKey) &&
      beijingDay(session.endedAt) >= cutoff && allowed(session);
  }

  function pending(roomId, refresh = false) {
    const at = now(), cutoff = beijingDay(at - 29 * 1440 * minute);
    const candidates = roomId ? [resolve(roomId)] : store.list('session');
    const due = candidates.filter(row => {
      if (!eligible(row, cutoff)) return false;
      const prior = checked.get(row.roomId);
      return !prior || prior.next <= at || !sameReceipt(prior, row) || refresh && at - prior.asOf >= minute;
    });
    const priority = row => checked.get(row.roomId)?.next ?? 0;
    const selected = [];
    for (const row of due.sort((a, b) => priority(a) - priority(b) || b.endedAt - a.endedAt)) {
      if (roomId || resolve(row.roomId)) selected.push(row.roomId);
      if (selected.length === 8) break;
    }
    return selected;
  }

  function accept(roomIds, response) {
    const at = now();
    if (!isAccountList(roomIds) || !roomIds.length || roomIds.length > 8 ||
        !hasFields(response, ['asOf', 'rooms'], []) || !Number.isSafeInteger(response.asOf) ||
        response.asOf > at || response.asOf <= at - 5 * minute || !Array.isArray(response.rooms) ||
        response.rooms.length > roomIds.length) return false;
    const {asOf, rooms} = response;
    const sessions = new Map(roomIds.map(id => [id, resolve(id)]));
    const cutoff = beijingDay(at - 29 * 1440 * minute);
    const accepted = new Map();
    for (const data of rooms) {
      const session = sessions.get(data?.roomId);
      if (!eligible(session, cutoff) || accepted.has(data.roomId)) return false;
      if (session.corrected) {
        if (!validRoom(data, {...session, corrected: false}, asOf)) return false;
        const facts = store.list('session', {roomId: session.roomId, versions: true});
        const windows = operatorWindows({session, facts, events: data.windows, interference: data.interference,
          complete: false, at: asOf});
        if (windows.length !== data.windows.length || windows.some((row, i) => !consistent(data.windows[i], row))) return false;
        accepted.set(data.roomId, {...data, windows, complete: false});
        continue;
      }
      if (!validRoom(data, session, asOf)) return false;
      const windows = fillLocal(store, session, data, at);
      if (!windows) return false;
      accepted.set(data.roomId, {...data, windows});
    }
    const next = [];
    store.transaction(() => {
      for (const [roomId, session] of sessions) {
        if (!eligible(session, cutoff)) continue;
        const data = accepted.get(roomId);
        const prior = store.get('operator', roomId);
        if (prior?.asOf > asOf || checked.get(roomId)?.asOf > asOf) continue;
        const record = {roomId, binding: session.binding, receipt: stamp(session), asOf,
          complete: data?.complete === true, windows: data?.windows ?? [], interference: data?.interference ?? []};
        if (Buffer.byteLength(JSON.stringify(record)) > 500 * 1024) {
          Object.assign(record, {complete: false, windows: [], interference: [], uncertain: true});
        }
        const {complete} = record;
        const entry = {roomId, binding: session.binding, receipt: stamp(session), asOf};
        const delay = (complete || session.corrected) && session.mature ? 360 * minute : 5 * minute;
        next.push([roomId, {...entry, next: at + delay}]);
        if (!data && !prior) continue;
        if (!complete) record.uncertain = true;
        if (prior && isDeepStrictEqual({...prior, asOf}, record)) {
          if (prior.asOf < asOf) store.checkpoint('operator', roomId, record, at);
          if (!checked.has(roomId)) reconcile(roomId, at);
          continue;
        }
        store.append('operator', roomId, record, at);
        reconcile(roomId, at);
      }
    });
    for (const [id, entry] of next) checked.set(id, entry);
    if (checked.size > 4096) for (const [id, entry] of checked) if (entry.next <= at) checked.delete(id);
    return true;
  }

  function read(session) {
    if (!allowed(session)) return null;
    const evidence = store.get('operator', session.roomId);
    return sameReceipt(evidence, session) ? evidence : null;
  }
  function exclude(samples, actions, session, evidence) {
    if (!samples.length || session.status !== 'END') return;
    const saved = evidence ?? store.get('operator', session.roomId);
    if (sameInterval(saved, session)) applyInterference(samples, actions, saved);
  }
  function describe(session, decisions, samples) {
    const evidence = read(session);
    if (evidence?.complete || evidence?.windows.length || !allowed(session) ||
        !session.identified || !session.manual || session.status !== 'END') return operatorDetails(session, evidence, samples);
    const events = decisions.filter(row => row.kind === 'manual' && row.phase === 'verified' &&
      !row.sourceUnknown && row.sentAt && row.receivedAt && row.targetId && row.requestId)
      .map(row => ({...row, at: row.sentAt, until: row.receivedAt + 1, source: 'manual'}));
    if (!events.length) return operatorDetails(session, evidence, samples);
    const facts = store.list('session', {roomId: session.roomId, versions: true});
    const windows = operatorWindows({session, facts, events, interference: [], complete: false, at: now()});
    if (session.corrected && !windows.some(row => row.before || row.after)) return operatorDetails(session, evidence, samples);
    return operatorDetails(session, windows.length ? {...evidence, windows, complete: false} : evidence, samples);
  }

  function similar(session, windows) {
    if (!windows.length || !session.mature || session.manualMark || session.corrected || !allowed(session)) return [];
    const groups = new Map(windows.map(row => [directionKey(row), []]));
    const cutoff = beijingDay(session.startedAt - 29 * 1440 * minute);
    for (const candidate of store.list('session', {binding: session.binding})) {
      if (!candidate.mature || candidate.corrected || candidate.endedAt > session.startedAt ||
          beijingDay(candidate.endedAt) < cutoff) continue;
      const previous = resolve(candidate.roomId);
      if (!previous || previous.manualMark || previous.product !== session.product || previous.promotion !== session.promotion) continue;
      const saved = read(previous);
      if (!saved?.complete || !saved.windows.length) continue;
      const annotations = store.list('annotation', {roomId: previous.roomId, versions: true})
        .filter(row => row.binding === session.binding);
      const seen = new Set();
      for (const item of saved.windows.filter(ready).sort((a, b) => a.at - b.at)) {
        const key = directionKey(item);
        if (seen.has(key) || !groups.has(key) || !comparableLabels(item, previous, annotations)) continue;
        const {roomId, at, previous: from, next, before, after} = item;
        groups.get(key).push({roomId, at, previous: from, next, before, after, result: movement(item)});
        seen.add(key);
      }
    }
    const result = [];
    for (const row of windows) {
      const matches = groups.get(directionKey(row));
      if (matches.length) result.push(outcomeSummary(row.id, matches.sort((a, b) => b.at - a.at)));
    }
    return result;
  }
  function unavailable(roomIds) {
    const at = now();
    for (const id of roomIds) {
      const row = resolve(id);
      if (row && allowed(row)) checked.set(id, {binding: row.binding, receipt: stamp(row), next: at + minute, failed: true});
    }
  }
  const note = id => checked.get(id)?.failed ? '操作记录暂未更新，稍后刷新重试。' : '';
  return {pending, accept, read, exclude, describe, similar, note, unavailable, reset: () => checked.clear()};
}

export function applyInterference(samples, actions, evidence) {
  if (!evidence || !samples.length) return;
  if (evidence.complete === false) {
    for (const sample of samples) {
      sample.confounded = true;
      sample.reason ??= windowReasons.logGap;
    }
    return;
  }
  const changes = [...evidence.windows.map(row => ready(row) ? {at: row.at, until: row.after.through} : row),
    ...evidence.interference ?? []];
  if (!changes.length) return;
  const own = new Map(actions.filter(row => row.phase === 'verified' && row.requestId && row.pointId &&
    ['managed', 'creation'].includes(row.kind)).map(row =>
    [row.pointId, createHash('sha256').update(row.requestId).digest('hex')]));
  for (const sample of samples) {
    if (sample.confounded) continue;
    const id = own.get(sample.id);
    if (changes.some(row => row.at < sample.through + sample.durationMs && row.until > sample.through &&
        (!id || row.requestHash !== id))) {
      sample.confounded = true;
      sample.reason = windowReasons.operation;
    }
  }
}

export function operatorSamples({store, session, evidence, at, annotations: history}) {
  if (!session.mature || !evidence?.complete || session.corrected || session.manualMark || !validGoal(session)) return [];
  if (!comparableScope(session)) return [];
  const {roomId, accountIds, binding, endedAt} = session;
  const annotations = history ?? store.list('annotation', {roomId, versions: true}).filter(row => row.binding === binding);
  const samples = [];
  for (const row of evidence.windows) {
    if (!ready(row) || row.edition === 'project') continue;
    const tag = annotations.find(tag => tag.updatedAt <= row.at);
    const before = annotations.find(item => item.updatedAt <= row.before.from);
    if (!sameLearningContext(tag, session) || before && !sameLearningContext(before, session) ||
        annotations.some(item => item.updatedAt > row.before.from && item.updatedAt <= row.after.through &&
          !sameLearningContext(item, session))) continue;
    const {through, spendFen, orders: orderCount, after} = row;
    const context = pointContext({...session, ...goalSnapshot(tag, row.at), paired: {through, spendFen, orderCount}}, row, row.at);
    if (!context || !after.spendFen) continue;
    const id = store.digest('operator-sample', binding, roomId, row.id);
    samples.push({...context, id, accountIds, stage: row.stage, at: after.from, through: after.from, endedAt,
      durationMs: after.durationMs, spendFen: after.spendFen, orders: after.orders, availableAt: at, mature: true,
      confounded: false, operator: true, operatorId: row.id, operatorAt: row.at, operatorSource: row.source});
  }
  return samples;
}

function operatorDetails(session, evidence, samples) {
  const operatorWindows = evidence?.windows ?? [];
  const comparable = operatorWindows.filter(ready).length;
  const used = samples.filter(row => row.operator && !row.confounded).length;
  const operatorSummary = evidence && {total: operatorWindows.length, comparable, complete: evidence.complete, used};
  let operatorNote = '';
  if (session.corrected) operatorNote = operatorWindows.some(row => row.before || row.after) ?
    '本场数据已订正。仅展示订正后可核对的同期读数，未纳入经验验证。' : '场次数据已订正，原操作前后读数不参与验证。';
  else if (session.manualMark) operatorNote = '已标记其他人工干预，操作记录保留供复盘。';
  else if (evidence?.uncertain) operatorNote = '操作记录不完整，无法排除同期干扰。补齐前，本场窗口不计入验证。';
  else if (evidence && !evidence.complete) operatorNote = '部分操作未能完整核实，本场操作仅供回看。';
  else if (comparable > used) operatorNote = '只计入操作前已记录目标，且对照期间商品、促销、目标与干预标记未变的窗口。';
  else if (!operatorWindows.length && evidence?.complete) operatorNote = '完整记录中未发现能单独分析的投手调整。';
  else if (!operatorWindows.length && session.status === 'END' && session.manual) {
    operatorNote = '本场有人工操作，尚无完整的操作前后证据。';
  }
  return {operatorSummary, operatorWindows, operatorNote};
}

function actionFinding(row) {
  const action = changeText({...row, previousFen: row.previous, nextFen: row.next, rateDelta: row.next - row.previous}) ??
    (row.action === 'enable' ? '开启投放' : '暂停投放');
  function period(label, segment) {
    if (!segment) return '';
    const result = segment.costFen != null && segment.spendFen ? yuan(segment.costFen) + '/单' :
      '消耗 ' + yuan(segment.spendFen) + (segment.orders ? '，实单 ' + segment.orders + ' 单' : '，零实单');
    return label + '约 ' + Math.round(segment.durationMs / minute) + ' 分钟 ' + result;
  }
  return [action, period('操作前', row.before), period('操作后', row.after), !ready(row) && row.reason].filter(Boolean).join('，');
}

export function learningTakeaway({session, counts, card, operatorWindows, samples}) {
  if (card) {
    const source = card.role === 'source' || card.sourceRoomId === session.roomId;
    const label = counts.against ? '反例' : source ? '来源' : '支持';
    const targetCostFen = card.condition?.targetCostFen ?? card.targetCostFen;
    const matches = samples.filter(row => !!row.operator === !!card.operator &&
      (card.condition ? matchCondition(card.condition, row) : card.evidence?.some(item => item.id === row.id)));
    const sample = matches.find(row => {
      const stance = sampleStance({...row, targetCostFen});
      return stance && (counts.against ? stance !== card.stance : stance === card.stance);
    });
    const action = sample?.operator && operatorWindows.find(row => row.id === sample.operatorId);
    let note = card.text;
    if (action) note = actionFinding(action);
    else if (sample && counts.against) {
      const cost = averageFen(sample.spendFen, sample.orders);
      const result = cost !== null ? '实单成本 ' + yuan(cost) : '消耗 ' + yuan(sample.spendFen) +
        (sample.orders ? '，实单 ' + sample.orders + ' 单' : '，零实单');
      note = '开播第 ' + Math.floor((sample.through - session.startedAt) / minute) + ' 分钟起，' + result;
    }
    if (counts.against && sample) note += '。与原先的' + (card.stance === 'within' ? '达标' : '超标风险') + '判断相反。';
    if (source && card.status === 'archived') return '已归档 · ' + note;
    if (source && card.status === 'paused') return '已暂停 · ' + note;
    return label + ' · ' + note;
  }
  const action = operatorWindows.find(ready) ?? operatorWindows[0];
  if (action) return actionFinding(action);
  if (session.status !== 'END') return '正在记录投放变化，下播后核对整场结果。';
  if (!session.complete) return '等待消耗和实单核算到同一下播时点。';
  if (!session.mature) return '等待下播后 15 分钟的实单复核。';
  if (session.corrected) return '本场实单或消耗已订正，按更新后的数据重新核对。';
  if (session.manual) return '本场存在人工操作，暂时没有可单独验证的调整。';
  const {sessionSpendFen, orderCount, targetOrders, targetCostFen} = session;
  if (!sessionSpendFen) return '整场记录到 ' + orderCount + ' 单实单，暂无同期消耗可用于判断实单成本。';
  const cost = orderCount ? yuan(averageFen(sessionSpendFen, orderCount)) : null;
  if (!validGoal(session)) return (cost ? '整场实单成本 ' + cost : '整场消耗 ' + yuan(sessionSpendFen) + '，零实单') +
    '。未记录经营目标，本场留作对照。';
  const result = !cost ? '整场未出单' : '实单成本' +
    (BigInt(sessionSpendFen) <= BigInt(targetCostFen) * BigInt(orderCount) ? '达标' : '超标');
  const gap = orderCount < targetOrders ? '距目标还差 ' + (targetOrders - orderCount) + ' 单' : '单量已达标';
  const reason = samples.some(row => row.mature && !row.confounded && row.spendFen > 0) ?
    '相似窗口尚不足以提炼一致结论' : '暂无可独立验证的窗口';
  return result + '，' + gap + '。' + reason + '。';
}
