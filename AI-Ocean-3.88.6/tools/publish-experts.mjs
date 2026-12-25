import {readFileSync} from 'node:fs';
import {isDeepStrictEqual, parseArgs} from 'node:util';

const usage = 'node tools/publish-experts.mjs status|publish --company orgbravo|orgalpha [--config client.json] ' +
  '[--file reviewed.json] [--withdraw UUID ... | --withdraw-all] [--base 版本]';
const companies = ['orgbravo', 'orgalpha'];
const codes = new Set(['delay', 'scale', 'object', 'cooldown', 'budget', 'cost', 'restart', 'speed']);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const version = value => typeof value === 'string' && (value === '' || /^[a-f0-9]{64}$/u.test(value));
const fields = ['id', 'checks', 'stage', 'condition', 'level'];
class PublishError extends Error {}
function requireValid(ok, message) {
  if (!ok) throw new PublishError(message);
}

function options(args) {
  const string = {type: 'string'};
  let parsed;
  try {
    parsed = parseArgs({args, allowPositionals: true, tokens: true, options: {company: string, config: string, file: string,
      base: string, withdraw: {...string, multiple: true}, 'withdraw-all': {type: 'boolean'}}});
  } catch { throw new PublishError(usage); }
  const flags = parsed.tokens.filter(t => t.kind === 'option' && t.name !== 'withdraw').map(t => t.name);
  requireValid(new Set(flags).size === flags.length, usage);
  const {company, config, file, base, withdraw = [], 'withdraw-all': all} = parsed.values;
  const [action] = parsed.positionals;
  requireValid(parsed.positionals.length === 1 && ['status', 'publish'].includes(action) && companies.includes(company) &&
    config !== '' && file !== '' && (base === undefined || version(base)) && withdraw.every(uuid) &&
    !(all && (file || withdraw.length)) && !(action === 'status' && (file || all || withdraw.length || base !== undefined)), usage);
  requireValid(action !== 'publish' || file || all || withdraw.length, '发布时请使用 --file 指定复核文件。');
  return {action, company, config, base, all, withdraw: new Set(withdraw), file: file ?? null};
}

function validEntry({id, checks, stage, condition, level}) {
  return uuid(id) && Array.isArray(checks) && checks.length >= 1 && checks.length <= 3 &&
    new Set(checks).size === checks.length && checks.every(code => codes.has(code)) &&
    ['any', 'opening', 'steady', 'late'].includes(stage) && ['any', 'zero', 'positive'].includes(condition) &&
    ['check', 'risk'].includes(level);
}

function reviews(file, company, withdraw, {hasFields, parseServerJson}, validDetail) {
  let rows;
  try { rows = parseServerJson(readFileSync(file)); }
  catch { throw new PublishError('请检查复核文件路径、UTF-8 JSON 格式和重复字段。'); }
  const error = '请核对复核文件中的企业、编号、重复项、检查项和可选字段。';
  requireValid(Array.isArray(rows), error);
  const result = new Map();
  for (const row of rows) {
    requireValid(hasFields(row, ['company', 'id', 'checks'], ['label', 'stage', 'condition', 'level', 'detail']) &&
      companies.includes(row.company), error);
    if (row.company !== company) continue;
    if ('detail' in row) requireValid(validDetail(row.detail), '详情格式错误，已停止发布。');
    const {id, checks, stage = 'any', condition = 'any', level = 'check'} = row;
    requireValid(validEntry({id, checks, stage, condition, level}) && !result.has(id) && !withdraw.has(id), error);
    result.set(id, row);
  }
  return result;
}

async function visibleSources(send, wanted) {
  const {operator, admin} = await send('overview', {action: 'read'});
  requireValid(admin === true && operator?.status === 'active' && operator.deviceId, '当前设备没有知识管理权限。');
  const visible = new Map();
  let before, own = 0, pages = 0;
  do {
    requireValid(++pages <= 13, '已读满 13 页，仍无法核实完整来源，已停止发布。');
    const page = await send('knowledge', {action: 'agentOverview', kind: 'experience', ...(before && {before})});
    requireValid(page.admin === true && Array.isArray(page.rows), '无法核验经验来源。');
    for (const row of page.rows) {
      if (row.deviceId !== operator.deviceId || row.kind !== 'experience') continue;
      if (++own > 512) break;
      if (row.action === 'observe' && wanted.has(row.id)) visible.set(row.id, row);
    }
    if (!page.nextBefore || visible.size === wanted.size || own >= 512) break;
    requireValid(Number.isSafeInteger(page.nextBefore) && page.nextBefore > 0 && page.nextBefore < (before ?? Infinity),
      '经验分页游标无效。');
    before = page.nextBefore;
  } while (true);
  if (!visible.size) return new Map();
  const central = await send('knowledge', {action: 'central'});
  requireValid(central.admin === true && Array.isArray(central.rooms), '无法核验历史场次。');
  const rooms = new Map(central.rooms.map(room => [room.roomId, room]));
  const sources = new Map();
  for (const [id, row] of visible) {
    const room = rooms.get(row.roomId);
    if (!room?.endedAt || !isDeepStrictEqual(room.accountIds.toSorted(), row.accountIds.toSorted())) continue;
    sources.set(id, room.mature === true && !room.corrected && !room.reportRegressed && row.outcome?.status !== 'corrected');
  }
  return sources;
}

async function run({action, company, config, file, base, withdraw, all}) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const validation = await load('server-config');
  const changes = action === 'publish' && file ? reviews(file, company, withdraw, validation, (await load('expert-scope')).validExpertDetail) : new Map();
  const detailed = [...changes.values()].some(row => Object.hasOwn(row, 'detail'));
  if (detailed) requireValid(version(base) && [...changes.values()].every(row =>
    ['detail','stage','condition','level'].every(k => Object.hasOwn(row,k))),
    '详情发布需要基准版本与全部适用条件。');
  const {readClientConfig, centerConnection} = await load('client-config');
  const {callCenter} = await load('client-center');
  let connection;
  try {
    const {centerUrl, token, storageBinding} = readClientConfig(config);
    connection = centerConnection(centerUrl, token, storageBinding);
  } catch { throw new PublishError('无法读取工作台设备配置，请核对企业、路径与文件权限。'); }
  requireValid(connection, '请指定已授权的工作台设备配置。');
  const signal = AbortSignal.timeout(60_000);
  async function send(domain, request) {
    const body = {action: 'workspace', domain, request};
    requireValid(Buffer.byteLength(JSON.stringify(body)) <= 64 * 1024, '工作区请求正文超过 64 KiB，已停止发布。');
    const {data} = await callCenter(connection, '/api/control', body, signal);
    return data;
  }
  async function catalog(request) {
    const data = await send('knowledge', request);
    const {entries} = data;
    requireValid(data.company === company && version(data.version) && Array.isArray(entries) && entries.length <= 128 &&
      (data.version || !entries.length) && entries.every(entry => validation.hasFields(entry, fields, []) && validEntry(entry)) &&
      new Set(entries.map(entry => entry.id)).size === entries.length, '中心返回的企业、版本或条目未通过校验。');
    return data;
  }
  const status = () => catalog({action: 'expertStatus'});
  const current = await status();
  const result = {ok: true, company, version: current.version, count: current.entries.length};
  if (action === 'status') return result;
  requireValid(base === undefined || base === current.version, '指定的基准版本已变化，未发布。');
  const merged = new Map(current.entries.filter(row => !all && !withdraw.has(row.id)).map(row => [row.id, row]));
  const removed = current.entries.length - merged.size;
  for (const [id, change] of changes) merged.set(id, {...merged.get(id), ...change});
  const summary = {...result, changed: false, skipped: 0, downgraded: 0, removed};
  if (!changes.size && !removed) return summary;
  const sources = merged.size ? await visibleSources(send, merged) : new Map();
  const entries = [];
  for (const {id, checks, stage = 'any', condition = 'any', level = 'check'} of merged.values()) {
    if (!sources.has(id)) {
      summary.skipped++;
      continue;
    }
    const downgrade = level === 'risk' && !sources.get(id);
    if (downgrade) summary.downgraded++;
    entries.push({id, checks, stage, condition, level: downgrade ? 'check' : level});
  }
  if (detailed) {
    requireValid(!summary.skipped && !summary.downgraded && removed===withdraw.size &&
      isDeepStrictEqual(entries.map(row=>row.id),[...changes.keys()]),'必须按序完整复核在用来源、等级和撤回项。');
    const proposed = {schema:1, company, version:current.version || '0'.repeat(64),
      entries:entries.map(row=>({...row,detail:changes.get(row.id).detail}))};
    requireValid(Buffer.byteLength(JSON.stringify(proposed))<=128*1024 &&
      (await load('expert-catalog')).validExpertFile(proposed), '详情未通过完整性校验。');
  }
  requireValid(entries.length <= 128, '合并后超过 128 条，请先复核并显式撤回旧条目。');
  if (!removed && !summary.downgraded && !entries.some(entry => changes.has(entry.id))) return summary;
  requireValid(entries.length || !merged.size, '剩余来源均不可见，已停止发布以避免清空。');
  requireValid(current.entries.every(entry => !merged.has(entry.id) || sources.has(entry.id)),
    '已有条目的来源不可见，请核对原发布设备或显式撤回，未覆盖旧版本。');
  const published = await catalog({action: 'expertPublish', base: current.version, entries});
  const actual = await status();
  requireValid(published.version && actual.version === published.version && isDeepStrictEqual(entries, published.entries) &&
    isDeepStrictEqual(entries, actual.entries), '发布回读与预期不一致，请重新查询状态。');
  return {...summary, version: actual.version, count: entries.length, changed: current.version !== actual.version};
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run(options(process.argv.slice(2)))));
  } catch (error) {
    const message = error instanceof PublishError ? error.message : error.code === 'ERR_MODULE_NOT_FOUND' ?
      '工作台模块不完整，请核对两家工作台的生成结果。' : error.status === 409 ?
      '版本或来源已变化，请重新复核，未自动重试。' : '操作未能核实，请检查设备授权与中心状态，发布后请用 status 复查。';
    console.error(JSON.stringify({ok: false, status: error.status, error: message}));
    process.exitCode = 1;
  }
}
