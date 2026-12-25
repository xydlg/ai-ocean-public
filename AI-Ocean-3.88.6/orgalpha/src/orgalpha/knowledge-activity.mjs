import {createHash} from 'node:crypto';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {activityKey, createActivityReader, isApiOperator, mergedTasks, taskReference} from './center-activity-store.mjs';
import {createOperatorOwnership, projectRecords} from './operator-ownership.mjs';
import {amountFen, handle} from './ocean-data.mjs';
import {isAmountFen, isTaskRate, matches, validate} from './operations-evidence.mjs';
import {countsAsAttributable, countsAsInterference} from './receipt-state.mjs';
import {hasFields, isAccountId, isAccountList, isFingerprint, isTemplateId} from './server-config.mjs';

const missing = () => ({complete: false, events: [], interference: []});
const maxRows = 4096;
const maxEvents = 128;
const second = 1000;
const minute = 60 * second;
const editions = new Map([['项目', 'project'], ['单元', 'marketing'], ['定向调控任务', 'task'], ['定向溢价任务', 'task']]);
const switchValues = new Map([['开启', true], ['启用', true], ['正常', true], ['关闭', false], ['暂停', false]]);
const rateFields = new Set(['增幅', '溢价比例', '出价增幅']);
const fields = /^(?:修改\s*)?(?:(项目|单元|任务|广告)?(日预算|总预算|预算|出价增幅|出价|增幅|溢价比例|启停状态|投放状态|操作状态|状态)(?:\s*[:：]\s*|\s+))?(\S+?)\s*(?:->|→)\s*(\S+)$/u;
const layer = {standard: 'project', marketing: 'promotion', task: 'task'};
const nonHuman = /系统|自动|联动|平台规则|机器人|托管|API|SYSTEM|AUTO|^智能(?:调价|出价|调控|投放|优化|助手)?$/iu;
const linkedBid = /^修改定向调控任务(?:\(系统联动修改\)|（系统联动修改）)[:：] *([1-9]\d{0,19})(?:\([^()（）]*\)|（[^()（）]*）)?$/u;
const same = (a, b) => a && b && a.action === b.action && a.previous === b.previous && a.next === b.next;
const observedRate = value => Number.isSafeInteger(value) && value > 0 && value < 100;
const intersects = (a, b) => a.at < b.until && b.at < a.until;

function change(edition, field, previous, next, observed) {
  if (previous === next) return;
  if (field === 'enabled') {
    if (typeof previous !== 'boolean' || typeof next !== 'boolean') return;
    return {action: next ? 'enable' : 'pause', previous, next};
  }
  if (field === 'rate') {
    if (edition !== 'task') return;
    if (observed) {
      if (![previous, next].every(observedRate)) return;
    } else if (![previous, next].every(isTaskRate) || Math.abs(next - previous) > 5) return;
    return {action: 'adjust', previous, next};
  }
  if (![previous, next].every(isAmountFen)) return;
  return {action: field === 'budgetFen' ? 'budget' : 'bid', previous, next};
}

function amountChange(edition, field, from, to) {
  if (![from, to].every(value => /^\d{1,14}(?:\.\d{1,2})?元?$/u.test(value))) return;
  const cents = value => amountFen(value.replace(/元$/u, ''));
  try { return change(edition, field === '出价' ? 'bidFen' : 'budgetFen', cents(from), cents(to)); }
  catch { return; }
}

function rateChange(edition, from, to, observed) {
  if (![from, to].every(value => /^\d{1,2}[%％]$/u.test(value))) return;
  return change(edition, 'rate', Number(from.slice(0, -1)), Number(to.slice(0, -1)), observed);
}

function taskChange(changes) {
  let bid, rate;
  for (const line of changes) {
    if (/^修改\s*(?:年龄|年龄段|年龄定向|定向年龄)[:：]\s*.+?\s*(?:->|→)\s*.+$/u.test(line)) continue;
    const found = fields.exec(line);
    if (!found || found[1] && found[1] !== '任务') return;
    const [, , field, from, to] = found;
    if (field === '出价' && !bid) {
      bid = amountChange('task', field, from, to);
      if (!bid) return;
    } else if (rateFields.has(field) && !rate) {
      rate = rateChange('task', from, to, true);
      if (!rate) return;
    } else return;
  }
  if (bid && rate) return {...bid, compound: true, rateBefore: rate.previous, rateAfter: rate.next};
}

function budgetValue(line, position) {
  const found = /^修改(前|后)(?:\s*[:：]\s*|\s+)[¥￥]?(\d{1,14}|[1-9]\d{0,2}(?:,\d{3})+)(\.\d{1,2})?\s*元?$/u.exec(line);
  if (found?.[1] === position) return found[2].replaceAll(',', '') + (found[3] ?? '');
}

function setting(edition, {changes, title, objectType}, observed) {
  if (!edition || !Array.isArray(changes) || !changes.length || changes.length > 3 || typeof title !== 'string' ||
      changes.some(value => typeof value !== 'string' || value.length > 128)) return;
  const type = edition === 'task' ? '任务' : objectType;
  if (changes.length > 1) {
    if (observed && edition === 'task' && ['修改', '调整'].includes(title)) return taskChange(changes);
    if (changes.length !== 2) return;
    if (observed && title === '修改' && objectType === '项目') {
      const renamed = changes.find(line => /^修改 项目名称[:：] .+? (?:->|→) .+$/u.test(line));
      if (renamed) {
        const only = changes.filter(line => line !== renamed);
        const delta = setting(edition, {changes: only, title, objectType}, false);
        if (delta?.action === 'bid' || delta?.action === 'budget') return delta;
        return;
      }
    }
    const named = /^修改(项目|单元|任务)?(日预算|总预算|预算|出价)$/u.exec(title);
    if (!named || named[1] && named[1] !== type) return;
    if (observed && named[2].endsWith('预算')) {
      return amountChange(edition, named[2], budgetValue(changes[0], '前'), budgetValue(changes[1], '后'));
    }
    const from = /^修改前\s+(\S+)$/u.exec(changes[0])?.[1];
    const to = /^修改后\s+(\S+)$/u.exec(changes[1])?.[1];
    return amountChange(edition, named[2], from, to);
  }
  const found = fields.exec(changes[0]);
  if (!found) return;
  const [, kind, field, from, to] = found;
  const heading = title.replace(/^(?:修改|调整)/u, '');
  const titleType = /^(项目|单元|任务)/u.exec(heading)?.[1];
  if (kind && kind !== type && kind !== '广告' || titleType && titleType !== type) return;
  const label = heading.replace(/^(?:广告|项目|单元|任务)/u, '');
  const generic = ['修改', '调整', '调整广告设置', '修改广告设置'].includes(title);
  if (field?.endsWith('预算') || field === '出价') {
    if (!generic && label !== field && !(field.endsWith('预算') && label === '预算')) return;
    return amountChange(edition, field, from, to);
  }
  if (rateFields.has(field)) {
    if (!generic && label !== field) return;
    return rateChange(edition, from, to, observed);
  }
  const next = switchValues.get(to);
  if (!(generic && field || /^(?:启停|操作|投放)?状态$/u.test(label) ||
      switchValues.has(label) && switchValues.get(label) === next)) return;
  return change(edition, 'enabled', switchValues.get(from), next);
}

function editionOf({objectType, ownerType}) {
  const observed = editions.get(objectType);
  if (ownerType === undefined || ownerType === observed) return observed;
  if (observed === 'project' && (ownerType === 'standard' || ownerType === 'marketingProject')) return ownerType;
}

function logEntry(room, row, observed) {
  const {id, accountId, at, objectId, operator} = row;
  if (!/^ocean-[a-f0-9]{64}-\d+$/u.test(id) || at % second || typeof operator !== 'string') throw new Error('日志标识无效');
  const task = observed && row.projectTask;
  const targetId = task ? task.id : objectId;
  let typed = row;
  if (task) typed = {...row, objectType: '定向调控任务', ownerType: 'task', title: '修改'};
  else if (row.objectType === '' && row.ownerType === 'standard' && row.title === '修改项目状态') {
    typed = {...row, objectType: '项目'};
  }
  const edition = editionOf(typed);
  const until = Math.min(at + second, room.endedAt);
  const delta = row.scope === 'room' && isAccountId(objectId) && setting(edition, typed, observed);
  const eligible = !!delta && row.source === 'operator' && !nonHuman.test(operator) && until === at + second;
  const echo = (eligible || isApiOperator(operator)) && row.ownerType !== 'marketingProject';
  return {id, accountId, at, until, targetId, edition, delta, eligible, echo, source: 'platform',
    parentId: task ? objectId : row.ownerProject,
    uncertain: task && !task.confirmed || delta?.compound && row.changes.length !== 2};
}

function linkedTaskId(row, parent, validRate) {
  const id = linkedBid.exec(row.title)?.[1];
  if (!id || id === row.objectId || row.changes.length !== 1 ||
      typeof row.changes[0] !== 'string' || row.changes[0].length > 128) return;
  const found = fields.exec(row.changes[0]);
  if (!found || found[1] && found[1] !== '任务' || found[2] !== '出价') return;
  const task = amountChange('task', '出价', found[3], found[4]);
  if (!task) return;
  const rate = Math.round((task.previous - parent.previous) * 100 / parent.previous);
  const follows = (bid, linked) => Number.isSafeInteger(bid * (100 + rate)) &&
    Math.round(bid * (100 + rate) / 100) === linked;
  if (validRate(rate) && follows(parent.previous, task.previous) && follows(parent.next, task.next)) return id;
}

function collectLogs(room, records, logs, observed) {
  const groups = new Map();
  for (const row of records) {
    const entry = logEntry(room, row, observed);
    if (observed) entry.row = row;
    logs.push(entry);
    if (logs.length > maxRows) return false;
    if (row.scope !== 'room' || row.objectType !== '项目' || row.ownerType !== 'standard') continue;
    const key = JSON.stringify([row.at, row.objectId, row.operator]);
    const group = groups.get(key) ?? [];
    group.push({row, entry});
    groups.set(key, group);
  }
  // 常规“修改”由日志库归并，专用改价标题额外核对各联动任务调价前后的溢价比例。
  for (const group of groups.values()) {
    if (group.length < 2 || group.length > 128) continue;
    const parent = group.find(({row, entry}) => row.title === '修改项目出价' && entry.echo && entry.delta?.action === 'bid');
    if (!parent) continue;
    const children = group.filter(item => item !== parent);
    const ids = children.map(({row}) => linkedTaskId(row, parent.entry.delta, isTaskRate));
    if (ids.every(Boolean) && new Set(ids).size === children.length) {
      if (observed) parent.entry.linkedIds = ids.filter((id, i) => children[i].row[taskReference]?.id === id);
      for (const {entry} of children) entry.linked = true;
    }
  }
  return true;
}

function verifiedScope(row, {target, identity, layers}, room) {
  const {createdAt, sentAt, observedAt, requestId, step} = row;
  return row.state === 'verified' && row.revokedAt === null && isAccountId(requestId) &&
    Number.isSafeInteger(observedAt) && observedAt >= sentAt && observedAt < room.endedAt &&
    createdAt >= room.startedAt && createdAt <= sentAt && sentAt < row.expiresAt &&
    identity?.company === 'orgalpha' && identity.startedAt === room.startedAt && identity.anchorId === room.anchorId &&
    identity.awemeId === room.awemeId && target?.roomId === room.roomId && target.accountId === row.accountId &&
    Object.keys(target).every(key => target[key] === identity[key]) && Array.isArray(layers) && layers.length === step;
}

function confirmedOperation(row, plan, room, delta) {
  const {target, before, identity, layers, source, leaseId} = plan;
  const managed = source === 'managed';
  if (!delta || !row.owner.startsWith('operations:') || plan.route !== 'api' || plan.parentRequired !== false ||
      (managed ? !isAccountId(leaseId) : source !== 'manual' || leaseId != null) ||
      !isFingerprint(room.orderBinding) || plan.orderBinding !== room.orderBinding || !isAccountId(identity.projectId) ||
      identity.projectId !== before.projectId || (identity.projectId === target.id) !== (target.edition === 'standard') ||
      row.step !== 1 || layers[0] !== layer[target.edition]) return false;
  validate({action: 'prepare', requestId: row.requestId, target, source, ...(managed && {leaseId})});
  return matches(plan, row.step, JSON.parse(row.observed));
}

function confirmedCreation(row, {target, template, original, source, grantId, layers}, room) {
  if (!row.owner.startsWith('creation:') || source !== 'managed' || !isTemplateId(grantId) ||
      !hasFields(target, ['roomId', 'accountId', 'edition'], []) || template?.awemeId !== room.awemeId ||
      !isTemplateId(template.templateId) || !isFingerprint(template.fingerprint) || !isAmountFen(template.budgetFen) ||
      template.bidFen !== null && !isAmountFen(template.bidFen) || !Array.isArray(original) || !original.every(isAccountId) ||
      layers[0] !== 'project') return;
  const value = JSON.parse(row.observed);
  const fresh = id => isAccountId(id) && !original.includes(id);
  if (!hasFields(value, ['projectId', 'promotionId'], ['firstSentAt']) || !fresh(value.projectId)) return;
  const {projectId, promotionId, firstSentAt} = value;
  if (target.edition === 'standard' && row.step === 1 && promotionId === null && firstSentAt === undefined) return row.sentAt;
  if (target.edition === 'marketing' && row.step === 2 && layers[1] === 'promotion' && fresh(promotionId) &&
      projectId !== promotionId && Number.isSafeInteger(firstSentAt) &&
      firstSentAt >= row.createdAt && firstSentAt <= row.sentAt) return firstSentAt;
}

function receiptEntry(room, row) {
  const plan = JSON.parse(row.plan);
  const {identity, target, before} = plan;
  if (identity?.roomId !== room.roomId && target?.roomId !== room.roomId) return;
  const {sentAt, observedAt, accountId} = row;
  const at = Math.max(room.startedAt, row.step > 1 ? row.createdAt : sentAt);
  const until = row.state === 'pending' || observedAt == null || observedAt < sentAt ?
    room.endedAt : Math.min(room.endedAt, observedAt + 1);
  if (at >= until) throw new Error('调控时段无效');
  const key = ['enabled', 'rate', 'budgetFen', 'bidFen'].find(key => Object.hasOwn(target ?? {}, key));
  const delta = key && change(target.edition, key, before?.[key], target[key], false);
  const digest = createHash('sha256').update(row.requestId).digest('hex');
  const verified = verifiedScope(row, plan, room);
  const operation = verified && row.attributable === 1 && confirmedOperation(row, plan, room, delta);
  const creationAt = verified ? confirmedCreation(row, plan, room) : undefined;
  const ownRequest = operation && plan.source === 'managed' || creationAt !== undefined;
  return {id: 'manual-' + digest, accountId, at: creationAt ?? at, until, targetId: target?.id, edition: target?.edition,
    delta, eligible: operation && plan.source === 'manual', source: 'manual', requestHash: ownRequest ? digest : undefined};
}

function mergeReceipts(receipts, logs) {
  const pending = [...receipts];
  const key = row => row.accountId + '/' + row.targetId;
  const byObject = Map.groupBy(receipts, key);
  const echoes = new Map();
  for (const row of logs) {
    if (row.linked) continue;
    const nearby = byObject.get(key(row))?.filter(item => intersects(row, item) ||
      same(item.delta, row.delta) &&
      row.at < item.until + 2 * minute && item.at < row.until + 2 * minute);
    if (!nearby?.length) {
      if (!row.foreign) pending.push(row);
      continue;
    }
    const [receipt] = nearby;
    if (nearby.length === 1 && row.echo && !echoes.has(receipt) && same(receipt.delta, row.delta) &&
        (receipt.edition === row.edition || receipt.edition === 'standard' && row.edition === 'project')) {
      echoes.set(receipt, row);
      continue;
    }
    for (const item of nearby) {
      item.eligible = false;
      item.requestHash = undefined;
    }
    row.eligible = false;
    pending.push(row);
  }
  for (const [receipt, row] of echoes) {
    if (!intersects(receipt, row)) receipt.requestHash = undefined;
    receipt.at = Math.min(receipt.at, row.at);
    receipt.until = Math.max(receipt.until, row.until);
  }
  return pending;
}

const projectKey = row => JSON.stringify([row.accountId, row.objectId, row.operator]);

function linkedEvidence(row, bid) {
  if (row[taskReference]?.type !== 'linked' || !Array.isArray(row.changes)) return;
  return linkedTaskId(row, bid, observedRate);
}

function nearestEvent(events, at) {
  let nearest, distance = Infinity;
  for (const event of events) {
    const gap = Math.abs(event.row.at - at);
    if (gap > 10 * minute || gap > distance) continue;
    nearest = gap === distance ? undefined : event;
    distance = gap;
  }
  return nearest;
}

function reservation(row) {
  if (row?.scope !== 'room' || row.source !== 'operator' || nonHuman.test(row.operator) ||
      row.objectType !== '单元' || editionOf(row) !== 'marketing' || !isAccountId(row.objectId) ||
      row.title !== '修改' || row.changes.length !== 1) return;
  const match = /^(新增|取消|删除|撤销) 起量预约[:：]\s*起量方案([1-9]\d{0,2})(?:[:：]预算[:：](\d{1,10}(?:\.\d{1,2})?)元，生效时间[:：]立即生效)?$/u.exec(row.changes[0]);
  if (!match || match[1] === '新增' && !match[3]) return;
  const fen = match[3] ? amountFen(match[3]) : null;
  if (fen !== null && !isAmountFen(fen)) return;
  return {add: match[1] === '新增', number: match[2], fen};
}

function indexSequence(pending, blocked, sequence) {
  const {byId, blocks} = sequence;
  const projects = [];
  for (const entry of pending) {
    if (!entry.eligible) continue;
    const {row, id, delta} = entry;
    const operator = createHash('sha256').update(row.operator).digest('hex');
    const meta = {operator, parent: entry.parentId ?? entry.targetId, linked: 0};
    byId.set(id, meta);
    if (entry.uncertain || row.scope !== 'room' || row.ownerType !== 'standard') continue;
    const bid = entry.edition === 'standard' && delta.action === 'bid' ? delta : null;
    const tasks = new Set(entry.linkedIds);
    if (bid) {
      for (const child of row[mergedTasks] ?? []) {
        const taskId = linkedEvidence(child, bid);
        if (taskId) tasks.add(taskId);
      }
    }
    meta.linked = tasks.size;
    projects.push({id, row, bid, tasks, meta});
  }

  const grouped = Map.groupBy(projects, event => projectKey(event.row));
  const matches = [];
  const keys = new Map();
  function ordinal(...parts) {
    const key = JSON.stringify(parts);
    if (!keys.has(key)) keys.set(key, keys.size + 1);
    return keys.get(key);
  }
  for (const {row, at, until} of blocked) {
    const block = {at, until, type: 'other'};
    blocks.push(block);
    const booking = until === at + second && reservation(row);
    if (booking) {
      const {fen} = booking;
      const plan = ordinal(row.accountId, row.objectId, booking.number);
      if (booking.add) {
        const index = (sequence.reservations ??= []).push({at, until, fen}) - 1;
        block.boost = {plan, index, actor: ordinal(row.accountId, row.operator)};
      } else block.boost = {plan, cancel: true, fen};
    }
    const ref = row?.[taskReference];
    if (!ref || until !== at + second) continue;
    const events = grouped.get(projectKey(row));
    if (!events) continue;
    if (ref.type === 'created') {
      const event = nearestEvent(events, at);
      if (event) Object.assign(block, {type: 'created', eventId: event.id});
      continue;
    }
    const candidates = events.filter(event => event.bid && Math.abs(at - event.row.at) <= second &&
      linkedEvidence(row, event.bid));
    if (candidates.length !== 1) continue;
    const [event] = candidates;
    if (!event.tasks.has(ref.id)) matches.push({event, taskId: ref.id, block});
  }
  for (const group of Map.groupBy(matches, item => item.event.id + '/' + item.taskId).values()) {
    if (group.length !== 1) continue;
    const [{event, block}] = group;
    event.meta.linked++;
    Object.assign(block, {type: 'linked', eventId: event.id});
  }
}

function facts(room, pending, sequence) {
  const events = [], interference = [], blocked = [];
  pending.sort((a, b) => a.at - b.at || (sequence ? 0 : a.id.localeCompare(b.id)));
  for (const entry of pending) {
    const {id, accountId, at, until, targetId, edition, delta, eligible, source, requestHash, uncertain} = entry;
    if (!eligible || uncertain) {
      interference.push({at, until, ...(requestHash && {requestHash})});
      if (sequence) blocked.push(entry);
    }
    if (eligible) events.push({id, roomId: room.roomId, accountId, at, until, source, edition, targetId, ...delta});
    if (events.length > maxEvents || events.length + interference.length > maxRows) return missing();
  }
  if (sequence) indexSequence(pending, blocked, sequence);
  return {complete: true, events, interference};
}

function reconciledAt(saved, room, accountId, at) {
  if (!saved || saved.partial || saved.accountId !== accountId || saved.roomId !== room.roomId ||
      saved.startedAt !== room.startedAt || saved.endedAt !== room.endedAt) return;
  const checkpoint = JSON.parse(saved.checkpoint);
  if (checkpoint?.status !== 'ok' || checkpoint.complete !== true || checkpoint.truncated ||
      checkpoint.end !== room.endedAt || checkpoint.through !== room.endedAt - 1 ||
      !Number.isSafeInteger(checkpoint.reconciled) || checkpoint.reconciled < room.endedAt + 5 * minute ||
      !Number.isSafeInteger(checkpoint.last) || checkpoint.reconciled > checkpoint.last || checkpoint.last > at) return;
  return checkpoint.reconciled;
}

function validAdScope(room) {
  if (room.adEligible === false || room.adConflict || room.conflict || room.mixed || room.incomplete ||
      room.overlap || room.reportRegressed || room.dataIssue && room.dataIssue !== 'binding') return false;
  const a = room.orderAnalysis;
  return a === undefined || a?.source === 'ad' && a.scope === 'room' &&
    (a.from === undefined || a.from === room.startedAt) && (a.through === undefined || a.through === room.endedAt) &&
    (a.total === undefined || a.total === room.accountIds.length) && (a.covered === undefined || a.covered === room.accountIds.length);
}

export function createKnowledgeActivity({db}) {
  const ownership = createOperatorOwnership(db, reconciledAt);
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  let history, session, overlap, archived, controls, totals, snapshots, adOverlap;

  function historicalOwners(saved, room, at) {
    snapshots ??= db.prepare(`SELECT owners, touched, identity FROM td_activity_session
      WHERE accountId=? AND id<>? AND partial=0 AND (endedAt IS NULL OR endedAt<=?) AND touched<=? AND owners<>'[]'
      ORDER BY touched,id`);
    const matches = new Map(), conflicts = new Set();
    for (const snapshot of snapshots.iterate(saved.accountId, saved.id, at, at)) {
      const [accountId, , , anchorId, snapshotAwemeId] = JSON.parse(snapshot.identity);
      if (accountId !== saved.accountId) continue;
      for (const owner of JSON.parse(snapshot.owners)) {
        const [id, awemeId, edition, projectId] = owner;
        const match = matches.get(id);
        if (awemeId !== room.awemeId || snapshotAwemeId === room.awemeId && anchorId !== room.anchorId ||
            edition === null || match?.edition && edition && match.edition !== edition ||
            match?.projectId && projectId && match.projectId !== projectId) {
          conflicts.add(id);
        } else if (!match || !match.edition && edition || !match.projectId && projectId) {
          matches.set(id, {owner, edition, projectId, at: snapshot.touched});
        }
      }
    }
    for (const id of conflicts) matches.delete(id);
    return matches;
  }

  function receipts(room) {
    if (!exists.get('td_control_receipt')) return [];
    controls ??= db.prepare('SELECT *, ' + (exists.get('td_control_attribution') ? countsAsAttributable : '0') +
      ' AS attributable FROM td_control_receipt WHERE sentAt>=? AND sentAt<? ' +
      'AND accountId IN (SELECT value FROM json_each(?))' +
      (exists.get('td_control_step') ? ' AND (' + countsAsInterference + ')' : ''));
    return controls.iterate(room.startedAt, room.endedAt, JSON.stringify(room.accountIds));
  }

  function hasArchive(room, permitted) {
    if (!room.accountIds.every(id => permitted.has(id))) return false;
    if (exists.get('td_activity_session')) {
      session ??= db.prepare('SELECT * FROM td_activity_session WHERE identity=?');
      if (room.accountIds.some(id => session.get(activityKey(room, id)))) return true;
    }
    for (const row of receipts(room)) if (receiptEntry(room, row)) return true;
    return false;
  }

  function inspect(room, permitted, at, sequence) {
    const observed = !!sequence;
    if (!(permitted instanceof Set) || !isAccountList(room?.accountIds) || !room.accountIds.length ||
        !room.accountIds.every(id => permitted.has(id)) || !isAccountId(room.roomId) || !isAccountId(room.anchorId) ||
        room.demo || room.company !== undefined && room.company !== 'orgalpha' ||
        room.status !== undefined && room.status !== 'END' ||
        !handle(room.awemeId) || ![room.startedAt, room.endedAt, at].every(Number.isSafeInteger) ||
        room.startedAt <= 0 || room.startedAt >= room.endedAt || room.endedAt > at || at > 8_640_000_000_000_000 ||
        room.endedAt < beijingMidnight(beijingDay(at)) - 29 * 86_400_000 ||
        !exists.get('td_activity_session') || !exists.get('td_activity_record')) return missing();
    if (observed && !validAdScope(room)) return missing();
    try {
      history ??= createActivityReader(db);
      session ??= db.prepare('SELECT * FROM td_activity_session WHERE identity=?');
      totals ??= db.prepare('SELECT coalesce(sum(octet_length(value)),0) AS bytes FROM td_activity_record WHERE session=?');
      overlap ??= db.prepare("SELECT 1 FROM td_activity_session WHERE accountId=? AND id<>? AND startedAt<? " +
        "AND (endedAt IS NULL OR endedAt>?) AND (json_extract(identity,'$[3]')=? OR json_extract(identity,'$[4]')=?) LIMIT 1");
      if (observed && exists.get('dd_ad_archive')) {
        adOverlap ??= db.prepare(`SELECT 1 FROM dd_ad_archive WHERE active=1 AND roomId<>$roomId
          AND endedAt>$startedAt AND recordedAt<=$at AND json_extract(payload,'$.startedAt')<$endedAt
          AND json_extract(payload,'$.orderAnalysis.source')='ad' AND json_extract(payload,'$.orderAnalysis.scope')='room'
          AND (json_extract(payload,'$.anchorId')=$anchorId OR json_extract(payload,'$.awemeId')=$awemeId) LIMIT 1`);
        const {roomId, startedAt, endedAt, anchorId, awemeId} = room;
        if (adOverlap.get({roomId, startedAt, endedAt, anchorId, awemeId, at})) return missing();
      }
      if (!observed && exists.get('td_session_archive')) {
        const other = 'SELECT 1 FROM td_session_archive WHERE active=1 AND roomId<>$roomId ' +
          'AND endedAt>$startedAt AND startedAt<$endedAt AND ';
        archived ??= db.prepare(other + 'anchorId=$anchorId UNION ALL ' + other + 'awemeId=$awemeId LIMIT 1');
        const {roomId, startedAt, endedAt, anchorId, awemeId} = room;
        if (archived.get({roomId, startedAt, endedAt, anchorId, awemeId})) return missing();
      }
      const logs = [], changes = [];
      let availableAt = 0, inferred = false;
      for (const accountId of room.accountIds) {
        const saved = session.get(activityKey(room, accountId));
        const reconciled = reconciledAt(saved, room, accountId, at);
        if (!reconciled || history.deniedUntil(accountId) ||
            saved.bytes !== totals.get(saved.id).bytes ||
            overlap.get(accountId, saved.id, room.endedAt, room.startedAt, room.anchorId, room.awemeId)) return missing();
        availableAt = Math.max(availableAt, reconciled);
        let evidence = saved, matches;
        if (observed && saved.owners === '[]' && saved.bytes && room.mature && room.identified !== false) {
          matches = historicalOwners(saved, room, at);
          const owners = [...matches.values()].map(m => m.owner);
          if (owners.length) evidence = {...saved, owners: JSON.stringify(owners)};
        }
        const start = logs.length;
        const records = history.read(evidence, room, accountId, room.endedAt - 1, true);
        const rows = observed && saved.bytes ? projectRecords(saved, room, records, maxRows - start) : records;
        if (!collectLogs(room, rows, logs, observed)) return missing();
        if (!observed) continue;
        const entries = logs.slice(start);
        availableAt = Math.max(availableAt, ownership(room, saved, entries, at));
        if (matches) for (const entry of entries) {
          const match = matches.get(entry.row.objectId);
          if (!match) continue;
          if (entry.edition === 'marketingProject') entry.edition = 'project';
          inferred = true;
          availableAt = Math.max(availableAt, match.at);
        }
      }
      if (!observed) for (const row of receipts(room)) {
        const entry = receiptEntry(room, row);
        if (entry) changes.push(entry);
        if (changes.length > maxRows) return missing();
      }
      const pending = changes.length ? mergeReceipts(changes, logs) : logs.filter(row => !row.linked && !row.foreign);
      const result = facts(room, pending, sequence);
      if (observed && result.complete) result.availableAt = availableAt;
      if (inferred && sequence?.reservations) sequence.inferredReservations = true;
      if (inferred && result.events.length) {
        result.complete = false;
        result.ownerEvidence = 'historical';
      }
      return result;
    } catch {
      return missing();
    }
  }

  return {
    hasArchive,
    read: (room, permitted, at) => inspect(room, permitted, at, null),
    decisions(room, permitted, at) {
      const value = {byId: new Map(), blocks: []};
      const result = inspect(room, permitted, at, value);
      return Object.defineProperty(result, 'sequenceMeta', {value});
    },
  };
}
