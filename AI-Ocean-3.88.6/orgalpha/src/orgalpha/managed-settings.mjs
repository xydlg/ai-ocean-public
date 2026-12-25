import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {isAmountFen} from './operations-evidence.mjs';
import {hasFields, isFingerprint, isRecord} from './server-config.mjs';
import {managedExperienceReport} from './managed-experience.mjs';
import {checkedManagedLimits} from './managed-limits.mjs';

const tenant = 'orgalpha';
const categories = ['budgetFen', 'bidFen'];
const keys = ['maxValueFen', 'maxIncreaseBps', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen'];
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const reject = (status, publicMessage) => { throw Object.assign(new Error(publicMessage), {status, publicMessage}); };
const emptySamples = () => ({budgetFen: {rooms: 0, changes: 0}, bidFen: {rooms: 0, changes: 0}});

function checkedManual(input) {
  const bad = () => reject(400, '请核对上调金额和比例。');
  if (!isRecord(input) || !hasFields(input, [], categories)) bad();
  const result = {};
  for (const name of categories) {
    if (!Object.hasOwn(input, name)) continue;
    const values = input[name];
    if (!isRecord(values) || !hasFields(values, [], keys)) bad();
    const rule = {};
    for (const key of keys) {
      if (!Object.hasOwn(values, key)) continue;
      const value = values[key];
      if (!isAmountFen(value) || key === 'maxIncreaseBps' && value > 10_000) bad();
      rule[key] = value;
    }
    if (Object.keys(rule).length) result[name] = rule;
  }
  return result;
}

function constraints(project) {
  const result = {};
  for (const name of categories) {
    const cap = project.managedLimits?.[name];
    const maximum = name === 'budgetFen' ? project.maxBudgetFen : project.maxBidFen;
    if (!project.actions.includes(name) || !isAmountFen(maximum) || !cap || !keys.every(key => Object.hasOwn(cap, key))) {
      result[name] = null;
      continue;
    }
    result[name] = Object.freeze({...cap, maxValueFen: Math.min(maximum, cap.maxValueFen)});
  }
  return Object.freeze(result);
}

function resolveLimits(project, manual, bounds) {
  const result = {};
  for (const name of categories) {
    const cap = bounds[name];
    if (!cap) continue;
    const rule = {...cap};
    for (const [key, value] of Object.entries(manual[name] ?? {})) rule[key] = Math.min(cap[key], value);
    result[name] = rule;
  }
  if (!Object.keys(result).length) return {};
  return checkedManagedLimits({actions: project.actions, managedLimits: result}, isAmountFen);
}

export function createManagedSettings({db, now, project, accounts, busy}) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_managed_limits (
    revision INTEGER PRIMARY KEY, actor TEXT NOT NULL, savedAt INTEGER NOT NULL,
    policyVersion TEXT NOT NULL, manual TEXT NOT NULL, digest TEXT NOT NULL UNIQUE
  ) STRICT`);
  const last = db.prepare('SELECT * FROM td_managed_limits ORDER BY revision DESC LIMIT 1');
  const insert = db.prepare('INSERT INTO td_managed_limits VALUES(?,?,?,?,?,?)');
  const bounds = constraints(project);

  function snapshot(at) {
    const ids = [...new Set(accounts())].sort();
    const saved = last.get();
    const revision = saved?.revision ?? 0;
    const identity = JSON.stringify([ids, revision, saved?.digest]);
    if (saved && (saved.savedAt > at || saved.digest !== digest([tenant, revision, saved.actor,
      saved.savedAt, saved.policyVersion, saved.manual]))) reject(503, '上调设置的历史记录待核验。');
    const manual = saved ? checkedManual(JSON.parse(saved.manual)) : {};
    const effective = resolveLimits(project, manual, bounds);
    // 保持旧版无样本时的授权版本，经验变化只影响管理员看到的参考值。
    const version = digest([tenant, project.policyVersion, identity, {}, emptySamples(), effective]);
    return {ids, revision, version, manual, effective};
  }

  function reply(at) {
    const {ids, version, manual, effective} = snapshot(at);
    const report = ids.length ? managedExperienceReport(db, at, ids) : {defaults: {}, samples: emptySamples()};
    return {version, days: 60, ...report, manual, effective, bounds,
      ...(project.manualLimits && {manualLimits: project.manualLimits}),
      ...(project.fundAccountMode && {fundAccountMode: project.fundAccountMode}), asOf: at};
  }

  function dispatch(deviceId, request, authorize) {
    const at = now();
    if (!authorize() || !project.current()) reject(403, '当前管理员授权无效。');
    if (request.action === 'read' && hasFields(request, ['action'], [])) return reply(at);
    if (request.action !== 'save' || !hasFields(request, ['action','version','manual'], []) ||
        !isFingerprint(request.version)) reject(400, '请先重新读取上调设置。');
    const manual = JSON.stringify(checkedManual(request.manual));
    return transaction(db, () => {
      const prior = snapshot(at);
      if (request.version !== prior.version) reject(409, '项目或设置已变化，请刷新核对。');
      if (busy(at)) reject(409, '有托管或待核操作，请先停止并完成核验。');
      if (!authorize() || !project.current()) reject(403, '当前管理员授权无效。');
      const row = [prior.revision + 1, deviceId, at, project.policyVersion, manual];
      insert.run(...row, digest([tenant, ...row]));
      return reply(at);
    });
  }

  function fundingSnapshot() {
    const {version, effective} = snapshot(now());
    return {policyVersion: project.policyVersion, settingsVersion: version,
      managedLimits: Object.keys(effective).length ? effective : undefined};
  }
  return {dispatch, fundingSnapshot, effective: () => fundingSnapshot().managedLimits, version: () => snapshot(now()).version};
}
