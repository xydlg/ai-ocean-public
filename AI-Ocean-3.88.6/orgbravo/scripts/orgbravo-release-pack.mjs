import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {clientSources, desktopFiles, readReleaseVersion, readSources, writeRelease} from './orgbravo-release-files.mjs';

const classification = 'src/observation/company-classification.mjs';
const book = 'src/simple/closed-ad-book.mjs';
const platform = 'src/simple/closed-ad-platform.mjs';
const creationSources = new Map([
  [book, '07729632359c2855ad61a756e00ea48af3456c0395a407b0f6a4dcae02340302'],
  [platform, 'e7641c3167e8616991fe7f4731903b870e5b418446b648d3f310607ab263fa04'],
  ['src/simple/learned-ad-templates.mjs', '7870091afec1d2a83c9f06792ee83a2d1e91236f0b494e80bde6ebdf0e04c49d'],
  ['src/simple/marketing-batch-preview.mjs', 'eeeb2d03d312a3d351557f9a85963f5a3c6002ff3b9f19453ace928db335f476'],
  ['src/simple/marketing-source-preview.mjs', 'a4e8bb8ba7c2f38c1cb5eaf211ce434894163bddadb0d90276d977a52ae7f65c'],
  ['src/simple/standard-ad-driver.mjs', '9a0a651fc434603b6639bb72ba623e38fd345ce481dab9eafa06139eccc5414e'],
  ['src/simple/standard-ad-driver-worker.mjs', 'bf408c800405c5deca6f47a15c2f06c125299e32c19a90034a177b28fa8c5721'],
  ['src/marketing/identifiers.mjs', '6c15c0000c9b0561182e61e5f4a1dc442d815794e699fa65ba71a33911965e84'],
]);

const centerSources = [
  'src/orgbravo/center-ad-samples.mjs',
  'src/orgbravo/center-coverage.mjs',
  'src/orgbravo/center-order-delay.mjs',
  'src/orgbravo/cold-trial-policy.mjs',
  'src/orgbravo/cold-trial.mjs',
  'src/orgbravo/experiment-center.mjs',
  'src/orgbravo/experiment-stats-interval.mjs',
  'src/orgbravo/experiment-stats.mjs',
  'src/orgbravo/growth-authorization.mjs',
  'src/orgbravo/growth-checks.mjs',
  'src/orgbravo/growth-risk.mjs',
  'src/orgbravo/receipt-state.mjs',
  'src/orgbravo/safety-execution.mjs',
  'src/orgbravo/safety-guard.mjs',
  'src/orgbravo/strategy-signals.mjs',
  'src/orgbravo/strategy-windows.mjs',
  'src/orgbravo/business-directory.mjs',
  'src/orgbravo/center-version.mjs',
  'src/orgbravo/decision-capture.mjs',
  'src/orgbravo/decision-context.mjs',
  'src/orgbravo/decision-control.mjs',
  'src/orgbravo/decision-effects.mjs',
  'src/orgbravo/decision-evidence.mjs',
  'src/orgbravo/decision-grade.mjs',
  'src/orgbravo/decision-holds.mjs',
  'src/orgbravo/decision-journal.mjs',
  'src/orgbravo/decision-local.mjs',
  'src/orgbravo/decision-patterns.mjs',
  'src/orgbravo/decision-phases.mjs',
  'src/orgbravo/decision-steps.mjs',
  'src/orgbravo/decision-summary.mjs',
  'src/orgbravo/knowledge-directory.mjs',
  'src/orgbravo/knowledge-recheck.mjs',
  'src/orgbravo/operator-barriers.mjs',
  'src/orgbravo/operator-closing.mjs',
  'src/orgbravo/operator-ownership.mjs',
  'src/orgbravo/operator-results.mjs',
  'src/orgbravo/project-policy.mjs',
  'src/orgbravo/project-reads.mjs',
  'src/orgbravo/project-runtime.mjs',
  'src/orgbravo/selection-control.mjs',
  'src/orgbravo/agent-center.mjs',
  'src/orgbravo/agent-event.mjs',
  'src/orgbravo/agent-insights.mjs',
  'src/orgbravo/agent-outcome.mjs',
  'src/orgbravo/agent-store.mjs',
  'src/distribution/orders.mjs',
  'src/observation/api-accounts.mjs',
  'src/observation/api-daily.mjs',
  classification,
  'src/runtime/private-db.mjs',
  'src/runtime/transaction.mjs',
  'src/simple/anchor-orders-source.mjs',
  'src/simple/today-live-rooms-time.mjs',
  'src/orgbravo/archive.mjs',
  'src/orgbravo/center-activity.mjs',
  'src/orgbravo/center-activity-store.mjs',
  'src/orgbravo/center-reports.mjs',
  'src/orgbravo/center-rooms.mjs',
  'src/orgbravo/center-selection.mjs',
  'src/orgbravo/center-capacity.mjs',
  'src/orgbravo/center-store.mjs',
  'src/orgbravo/center.mjs',
  'src/orgbravo/control-capacity.mjs',
  'src/orgbravo/control-evidence.mjs',
  'src/orgbravo/control-store.mjs',
  'src/orgbravo/control.mjs',
  'src/orgbravo/cost-basis.mjs',
  'src/orgbravo/directory-coverage.mjs',
  'src/orgbravo/experience-actions.mjs',
  'src/orgbravo/experience-catalog.mjs',
  'src/orgbravo/experience-library.mjs',
  'src/orgbravo/experience-patterns.mjs',
  'src/orgbravo/experience-reader.mjs',
  'src/orgbravo/experience-review.mjs',
  'src/orgbravo/experience-validation.mjs',
  'src/orgbravo/expert-catalog.mjs',
  'src/orgbravo/expert-scope.mjs',
  'src/orgbravo/knowledge-access.mjs',
  'src/orgbravo/knowledge-activity.mjs',
  'src/orgbravo/knowledge-center.mjs',
  'src/orgbravo/knowledge-mirror.mjs',
  'src/orgbravo/knowledge-rooms.mjs',
  'src/orgbravo/learning-operator-windows.mjs',
  'src/orgbravo/learning-patterns.mjs',
  'src/orgbravo/learning-policy.mjs',
  'src/orgbravo/no-order-risk.mjs',
  'src/orgbravo/ocean-candidates.mjs',
  'src/orgbravo/ocean-data.mjs',
  'src/orgbravo/ocean-detail-cache.mjs',
  'src/orgbravo/ocean-detail.mjs',
  'src/orgbravo/ocean-live.mjs',
  'src/orgbravo/ocean-logs.mjs',
  'src/orgbravo/ocean-throttle.mjs',
  'src/orgbravo/ocean-transport.mjs',
  'src/orgbravo/ocean.mjs',
  'src/orgbravo/managed-limits.mjs',
  'src/orgbravo/managed-observation.mjs',
  'src/orgbravo/managed-amounts.mjs',
  'src/orgbravo/managed-experience.mjs',
  'src/orgbravo/managed-settings.mjs',
  'src/orgbravo/operations-evidence.mjs',
  'src/orgbravo/operations-leases.mjs',
  'src/orgbravo/operations-receipts.mjs',
  'src/orgbravo/operations-observation.mjs',
  'src/orgbravo/operations.mjs',
  'src/orgbravo/operator-catalog.mjs',
  'src/orgbravo/operator-episodes.mjs',
  'src/orgbravo/operator-lessons.mjs',
  'src/orgbravo/operator-reader.mjs',
  'src/orgbravo/operator-sequence-reader.mjs',
  'src/orgbravo/operator-sequences.mjs',
  'src/orgbravo/operator-strategies.mjs',
  'src/orgbravo/recovery.mjs',
  'src/orgbravo/risk.mjs',
  'src/orgbravo/roster-store.mjs',
  'src/orgbravo/roster.mjs',
  'src/orgbravo/safety-common.mjs',
  'src/orgbravo/safety-objects.mjs',
  'src/orgbravo/safety-room.mjs',
  'src/orgbravo/safety-stop.mjs',
  'src/orgbravo/safety-store.mjs',
  'src/orgbravo/safety.mjs',
  'src/orgbravo/selection.mjs',
  'src/orgbravo/server-config.mjs',
  'src/orgbravo/server-orders.mjs',
  'src/orgbravo/server.mjs',
  'src/orgbravo/settlement.mjs',
  'src/orgbravo/spi-protocol.mjs',
  'src/orgbravo/spi-store.mjs',
  'src/orgbravo/spi.mjs',
  'src/orgbravo/team-policy.mjs',
  'src/orgbravo/team.mjs',
  'src/orgbravo/timeline.mjs',
  'src/orgbravo/request-trace.mjs',
  'src/orgbravo/version.mjs',
  'src/orgbravo/discovery.mjs',
  'src/orgbravo/workspace.mjs',
];
const sample = 'deploy/orgbravo-v2/config.json.example';
const centerOnly = [
  'src/orgbravo/operations-gateway.mjs',
  ...creationSources.keys(),
  'src/orgbravo/creation-center.mjs',
  'src/orgbravo/creation-center-store.mjs',
  'src/orgbravo/creation-driver.mjs',
  'src/orgbravo/creation-driver-config.mjs',
  'src/orgbravo/creation-driver-marketing.mjs',
  'src/orgbravo/creation-driver-standard.mjs',
  'scripts/orgbravo-device.mjs',
  'scripts/orgbravo-restore.mjs',
  'scripts/orgbravo-spi.mjs',
  'src/orgbravo/admin-files.mjs',
  'src/orgbravo/device-admin.mjs',
  'src/orgbravo/maintenance-backup.mjs',
  'src/orgbravo/maintenance.mjs',
  'src/orgbravo/spi-admin.mjs',
  'src/orgbravo/ocean-core.mjs',
  'src/orgbravo/writer.mjs',
  'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service',
  'deploy/orgbravo-v2/ai-ocean-orgbravo-v2.service.d/10-orgbravo.conf.example',
  sample,
  'deploy/orgbravo-v2/nginx-location.conf.example',
  'deploy/orgbravo-v2/ops/verify-state.py',
];
const demoCommand = '体验企业乙2.0.command';
const demoOnly = [
  'scripts/orgbravo-demo.mjs',
  'scripts/orgbravo-demo-data.mjs',
];
const desktopOnly = ['打开投放看板.command', '导入企业乙设备.command'];
const help = releaseVersion => `用法为 node scripts/orgbravo-release-pack.mjs --out 新目录
在已有父目录下新建权限为 700 的目录，生成企业乙 ${releaseVersion} 的 Center、Desktop、Demo。
每个包的 SHA-256 摘要按相对路径和文件内容计算。通用包不签发设备授权。
Desktop 通过 Center 调用巨量官方 API，调整智擎项目、标准版单元和定向溢价任务的开关、预算和出价。Demo 使用本机合成数据。`;

function outputPath(args, usage) {
  const options = {out: {type: 'string'}, help: {type: 'boolean'}};
  let parsed;
  try {
    parsed = parseArgs({args, options, tokens: true});
  } catch {
    throw new Error(usage);
  }
  const {values, tokens} = parsed;
  if (tokens.length === 1 && values.help) return null;
  if (tokens.length !== 1 || !values.out?.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(values.out)) throw new Error(usage);
  return values.out;
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function digest(files) {
  const hashes = files.map(([path, bytes]) => path + '\0' + sha256(bytes) + '\n');
  return sha256(hashes.sort().join(''));
}

function scopeSharedSources(sources) {
  const reviewed = new Map([[classification, '76f3a1f154c0132aaf6dee3e6e458f15796f64c9d2c15e0116369cd25b3ab7c3'], ...creationSources]);
  for (const [path, expected] of reviewed) {
    if (sha256(sources.get(path)) !== expected) throw new Error('共用源文件已变化，请重新核对发布范围和摘要 ' + path);
  }
  // 离线单企业包仅保留企业乙分支，未识别的跨企业引用仍由分发检查拒绝。
  const shared = ['capture', 'control', 'effects', 'evidence', 'grade', 'journal', 'local', 'patterns', 'phases', 'steps', 'summary'];
  for (const name of shared) {
    const path = 'src/orgbravo/decision-' + name + '.mjs';
    const text = sources.get(path).toString()
      .replace("Symbol('orgalpha.adSamples')", "Symbol('adSamples')")
      .replaceAll("['orgbravo', 'orgalpha']", "['orgbravo']")
      .replaceAll(/\b(?:room\??\.|row\.)?(?:company|tenant) === 'orgalpha'/gu, 'false')
      .replaceAll("row.company !== 'orgalpha'", 'true')
      .replaceAll("'orgbravo' : 'orgalpha'", "'orgbravo' : null")
      .replaceAll("'orgalpha' : 'orgbravo'", "null : 'orgbravo'")
      .replace(/^[ ]*\/\/ .*企业甲.*\n/mu, '');
    sources.set(path, Buffer.from(text));
  }
  const companies = "import {companies} from '../dashboard/company-accounts.mjs';";
  const scoped = "const companies = ['orgbravo'];";
  const defaults = `export function createClosedAdPlatform({directory = join(homedir(), '.local/share/ai-ocean-public/1.01'),
  configFile = process.env.AI_OCEAN_CLOSED_AD_CONFIG || join(directory, 'closed-ad-platform.json'),
  env = process.env, clock = Date.now, fetchImpl = fetch, callRelay = callClosedAdRelay} = {}) {`;
  sources.set(classification, Buffer.from(sources.get(classification).toString()
    .replace(/^ {2}\['[^'\n]+','(?!orgbravo')[a-z]+'\],\n/mu, '')));
  sources.set(book, Buffer.from(sources.get(book).toString()
    .replace(companies, scoped)
    .replace(/CHECK\(company IN \('[a-z]+','orgbravo'\)\)/u, "CHECK(company='orgbravo')")));
  sources.set(platform, Buffer.from(sources.get(platform).toString()
    .replace(companies, scoped)
    .replace("import {homedir} from 'node:os';\n", '')
    .replace("import {callClosedAdRelay} from './closed-ad-relay.mjs';\n", '')
    .replace(defaults, 'export function createClosedAdPlatform({directory, configFile, env, clock, fetchImpl, callRelay}) {')));
}

async function checkSample(bytes) {
  const {hasFields, isInterval, isPort, parseServerJson} = await import('../src/orgbravo/server-config.mjs');
  const invalid = () => new Error('部署样例须使用默认数据目录、有效端口和间隔，设备和消息任务列表须为空。');
  let value;
  try { value = parseServerJson(bytes); }
  catch { throw invalid(); }
  if (!hasFields(value, ['directory', 'port', 'intervalMs', 'devices', 'spiTasks'], []) ||
      value.directory !== '/var/lib/ai-ocean-orgbravo-v2' || !isPort(value.port) || value.port === 0 ||
      !isInterval(value.intervalMs) || !Array.isArray(value.devices) || value.devices.length ||
      !Array.isArray(value.spiTasks) || value.spiTasks.length) throw invalid();
}

async function main(args) {
  const releaseVersion = await readReleaseVersion();
  const usage = help(releaseVersion);
  const output = outputPath(args, usage);
  if (output === null) {
    console.log(usage);
    return;
  }
  const sources = await readSources([...centerSources, ...centerOnly, demoCommand, ...demoOnly, ...desktopOnly], scopeSharedSources);
  await checkSample(sources.get(sample));
  const select = paths => [...new Set(paths)].map(path => [path, sources.get(path)]);
  const packages = [
    ['Center', select([...centerSources, ...centerOnly])],
    ['Desktop', [...select(desktopOnly), ...await desktopFiles(sources)]],
    ['Demo', [[`体验企业乙${releaseVersion}.command`, sources.get(demoCommand)], ...select([...demoOnly, ...centerSources, ...clientSources])]],
  ];
  const files = packages.flatMap(([name, entries]) => entries.map(([path, bytes]) => [name + '/' + path, bytes]));
  process.umask(0o077);
  await writeRelease(output, files);
  for (const [name, entries] of packages) console.log(`${name}  ${entries.length} 个文件  SHA-256 ${digest(entries)}`);
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
