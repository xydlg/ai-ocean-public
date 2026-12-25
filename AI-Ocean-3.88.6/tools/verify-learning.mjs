import {lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {readTransaction} from '../core/src/runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../core/src/simple/today-live-rooms-time.mjs';
import {learningReport} from './learning-report.mjs';

const usage = 'node tools/verify-learning.mjs --company orgbravo|orgalpha --config client.json --db learning.sqlite ' +
  '[--at 带时区的ISO时间或毫秒] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--recent-days 天数]';
const dayMs = 86_400_000;
const invalid = () => new Error(usage);
const unstable = () => new Error('数据库仍有未合并的日志或读取期间发生变化，请使用一致的 SQLite 快照。');
const unavailable = () => new Error('无法读取本机知识库，请核对企业配置、文件权限和数据库完整性。');

function midnight(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw invalid();
  const start = beijingMidnight(day);
  if (!Number.isSafeInteger(start) || beijingDay(start) !== day) throw invalid();
  return start;
}

function cutoff(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) throw invalid();
  midnight(value.slice(0, 10));
  return Date.parse(value);
}

function bounds({from, to, at, recentDays}) {
  const start = from === undefined ? 0 : midnight(from);
  const end = to === undefined ? at : Math.min(at, midnight(to) + dayMs - 1);
  if (!Number.isSafeInteger(at) || at > Date.now() || at <= 0 || end < start ||
      !Number.isSafeInteger(recentDays) || recentDays < 1) throw invalid();
  const recentStart = Math.max(start, beijingMidnight(beijingDay(end)) - (recentDays - 1) * dayMs);
  return {start, at: end, recentStart};
}

function fileState(path, isPrivateFile) {
  const info = lstatSync(path);
  if (!isPrivateFile(path, info)) throw unavailable();
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = lstatSync(path + suffix, {throwIfNoEntry: false});
    if (sidecar && (!sidecar.isFile() || sidecar.size)) throw unstable();
  }
  return [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join('/');
}

function readSnapshot(path, isPrivateFile, work) {
  const before = fileState(path, isPrivateFile);
  // 普通只读连接仍可能创建 WAL 伴随文件，immutable 只适用于无待合并日志的稳定副本。
  const uri = pathToFileURL(path).href + '?mode=ro&immutable=1';
  using db = new DatabaseSync(uri, {readOnly: true});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
  const result = readTransaction(db, () => work(db));
  if (fileState(path, isPrivateFile) !== before) throw unstable();
  return result;
}

export async function verifyLearning({company, config, db, at = Date.now(), from, to, recentDays = 30}) {
  if (!['orgbravo', 'orgalpha'].includes(company) || !config || !db) throw invalid();
  const range = bounds({at, from, to, recentDays});
  const base = '../' + company + '/src/';
  const load = name => import(base + company + '/' + name + '.mjs');
  const {centerConnection, deviceScope, readClientConfig} = await load('client-config');
  const {isPrivateFile} = await import(base + 'runtime/private-db.mjs');
  const {readLearningLog} = await load('learning-store');
  const {pointContext} = await load('learning-evidence');
  const {recentPairedWindows} = await load('learning-operator-windows');
  const {learningHealth} = await load('learning-review');
  const {blindSummary} = await load('learning-evaluation');
  const {blindExperimentSummary} = await load('learning-experiment');
  const {settledExperimentSession} = await load('experiment-stats');
  const policy = await load('learning-policy');
  const replay = await load('learning-replay');
  const {centerUrl, token, storageBinding} = readClientConfig(resolve(config));
  const connection = centerConnection(centerUrl, token, storageBinding);
  if (!connection) throw unavailable();
  const scope = deviceScope(connection, 'learning');
  return readSnapshot(resolve(db), isPrivateFile, database => {
    const log = kinds => readLearningLog({db: database, scope, at: range.at, kinds});
    return learningReport({company, log, range, policy, replay, pointContext, recentPairedWindows,
      learningHealth, settledExperimentSession, blindSummary, blindExperimentSummary});
  });
}

function argumentsFor(args) {
  const keys = ['company', 'config', 'db', 'at', 'from', 'to', 'recent-days'];
  const options = Object.fromEntries(keys.map(key => [key, {type: 'string'}]));
  let values;
  try { ({values} = parseArgs({args, options})); }
  catch { throw invalid(); }
  const {company, config, db, from, to, at, 'recent-days': days} = values;
  if (days !== undefined && !/^\d+$/u.test(days)) throw invalid();
  return {company, config, db, from, to, at: at === undefined ? undefined : cutoff(at),
    recentDays: days === undefined ? undefined : Number(days)};
}

if (import.meta.main) {
  try {
    const report = await verifyLearning(argumentsFor(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch (error) {
    const allowed = [usage, unstable().message];
    const message = allowed.includes(error.message) ? error.message : unavailable().message;
    process.stderr.write(JSON.stringify({ok: false, error: message}) + '\n');
    process.exitCode = 1;
  }
}
