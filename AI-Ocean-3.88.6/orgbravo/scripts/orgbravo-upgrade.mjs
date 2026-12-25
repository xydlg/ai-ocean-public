import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {accessSync, closeSync, constants, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir, release, tmpdir} from 'node:os';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';

const usage = `node scripts/orgbravo-upgrade.mjs --check --current /已安装.app --candidate /新版本.app [--sha256 应用摘要]
node scripts/orgbravo-upgrade.mjs --install --current /已安装.app --candidate /新版本.app [--sha256 应用摘要]
node scripts/orgbravo-upgrade.mjs --rollback --current /已安装.app
从 2.x、3.1、3.2、3.3、3.5、3.80、3.81、3.82、3.83、3.84、3.85、3.86 或 3.87 升至 3.88 时，请先退出旧应用，使用已核实来源的新版升级脚本。
仅选择本机已解压的企业乙应用。内部签名须另从管理员获取应用目录 SHA-256，归档摘要仅用于校验 ZIP。`;
const identifier = 'invalid.example.ai-ocean.orgbravo-v2-launcher';
const legacyNodeHash = '27db838bb204ef7c21df2931f5656e4c8fb32e6e947f363a402b49714d32b5b1';
export const nodeHash = '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37';
export const nodeRequirement = 'identifier "node" and anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX" ' +
  'and certificate leaf[subject.CN] = "Developer ID Application: Node.js Foundation (HX7739G8FX)"';
const digestPattern = /^[a-f0-9]{64}$/u;
const teamPattern = /^[A-Z0-9]{10}$/u;
const hash = data => createHash('sha256').update(data).digest('hex');
const stat = path => lstatSync(path, {throwIfNoEntry: false});
const invalid = () => new UpgradeError('应用包结构、属主或路径不符合要求。');
const incompatible = () => new UpgradeError('应用标识、构建版本、系统或协议不兼容。');
const untrusted = () => new UpgradeError('签名、发布团队或管理员提供的应用摘要验证失败。');
const recoveryError = () => new UpgradeError('未找到与当前应用匹配的完整回退副本。');

class UpgradeError extends Error {}

export function developerRequirement(team) {
  if (typeof team !== 'string' || !teamPattern.test(team)) throw incompatible();
  return 'identifier "' + identifier + '" and anchor apple generic and certificate leaf[subject.OU] = "' + team +
    '" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
}

function safePath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path !== resolve(path) || !path.endsWith('.app') ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(path) || realpathSync(dirname(path)) !== dirname(path)) throw invalid();
  for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
    const row = stat(parent);
    if (!row?.isDirectory() || ![0, process.getuid()].includes(row.uid) ||
        (row.mode & 0o022) && !(row.uid === 0 && row.mode & 0o1000)) throw invalid();
  }
}

function privateEntry(path) {
  const row = stat(path);
  if (!row || row.uid !== process.getuid() || row.mode & 0o7022 ||
      !(row.isDirectory() || row.isFile() && row.nlink === 1)) throw invalid();
  return row;
}

export function canReplaceApplication(app) {
  try {
    safePath(app);
    accessSync(dirname(app), constants.W_OK | constants.X_OK);
    return privateEntry(app).isDirectory();
  } catch { return false; }
}

export function applicationDigest(app) {
  safePath(app);
  const digest = createHash('sha256');
  let count = 0, total = 0;
  function visit(path, depth) {
    if (depth > 16 || ++count > 2048) throw invalid();
    const full = join(app, path);
    const row = privateEntry(full);
    if (row.isDirectory()) {
      const names = readdirSync(full).sort();
      if (!names.length || !depth && (names.length !== 1 || names[0] !== 'Contents')) throw invalid();
      for (const name of names) {
        if (name.startsWith('.') || /[\p{C}\p{Zl}\p{Zp}]/u.test(name)) throw invalid();
        visit(join(path, name), depth + 1);
      }
      return;
    }
    total += row.size;
    if (!depth || row.size > 128 * 1024 * 1024 || total > 256 * 1024 * 1024) throw invalid();
    const bytes = readFileSync(full, {flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK});
    if (bytes.length !== row.size) throw invalid();
    digest.update(path.normalize('NFC') + '\0' + (row.mode & 0o111) + '\0' + hash(bytes) + '\n');
  }
  visit('', 0);
  return digest.digest('hex');
}

function run(program, args, failure) {
  const home = homedir();
  const env = {HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmpdir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'};
  const result = spawnSync(program, args, {env, cwd: dirname(program), encoding: 'utf8', timeout: 40_000,
    maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  if (result.status !== 0) throw failure();
  return result;
}

export function buildOrder(build) {
  if (typeof build !== 'string' || !/^(?:2\.0\.[02]|(?:2\.[1-8]|3\.(?:[1235]|8[0-8]))\.(?:0|[1-9]\d{0,3}))$/u.test(build)) throw incompatible();
  const [major, minor, patch] = build.split('.').map(Number);
  return ((major - 2) * 100 + minor) * 10_000 + patch;
}

export function verifyNodeHash(build, digest) {
  const legacy = buildOrder(build) <= buildOrder('2.1.11');
  if (digest !== nodeHash && !(legacy && digest === legacyNodeHash)) throw untrusted();
}

export function inspect(app) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || parseInt(release(), 10) < 23) throw incompatible();
  const sha256 = applicationDigest(app);
  const contents = join(app, 'Contents');
  const plist = join(contents, 'Info.plist');
  const data = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], invalid).stdout);
  const {CFBundleVersion: build, CFBundleShortVersionString: display} = data;
  const team = data.OrgbravoUpdateTeam ?? '';
  const order = buildOrder(build);
  if (data.CFBundleIdentifier !== identifier || data.CFBundleExecutable !== 'Orgbravo' ||
      data.CFBundlePackageType !== 'APPL' || data.LSMinimumSystemVersion !== '14.0' ||
      !(display === build.slice(0, build.lastIndexOf('.')) || build === '2.0.2' && display === build) ||
      data.CFBundleDisplayName !== '企业乙投放工作台 ' + display ||
      (data.OrgbravoProtocol !== '2.0' && !(build === '2.0.0' && !Object.hasOwn(data, 'OrgbravoProtocol'))) ||
      team !== '' && !teamPattern.test(team)) throw incompatible();
  for (const name of ['MacOS/Orgbravo', 'Helpers/node']) {
    const file = join(contents, name);
    if (!(privateEntry(file).mode & 0o100) ||
        run('/usr/bin/lipo', ['-archs', file], incompatible).stdout.trim() !== 'arm64') throw incompatible();
  }
  for (const name of ['scripts/orgbravo-mac-session.mjs', 'src/orgbravo/client.mjs', 'src/orgbravo/client-config.mjs']) {
    if (!privateEntry(join(contents, 'Resources/Desktop', name)).isFile()) throw invalid();
  }
  const runtime = join(contents, 'Helpers/node');
  verifyNodeHash(build, hash(readFileSync(runtime)));
  run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + nodeRequirement, runtime], untrusted);
  const requirement = team ? developerRequirement(team) + ' and notarized' : 'identifier "' + identifier + '"';
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + requirement, app], untrusted);
  if (!team && !/^Signature=adhoc$/mu.test(run('/usr/bin/codesign', ['-dv', '--verbose=4', app], untrusted).stderr)) {
    throw untrusted();
  }
  return {build, order, team, sha256};
}

function compare(current, candidate, sha256) {
  const installed = inspect(current);
  const next = inspect(candidate);
  if (next.order <= installed.order) throw new UpgradeError('请选择比当前构建更新的兼容版本。');
  if (installed.team !== next.team || (!installed.team || sha256 !== undefined) &&
      (!digestPattern.test(sha256) || sha256 !== next.sha256)) throw untrusted();
  return {installed, next};
}

export function checkUpgrade({current, candidate, sha256}) {
  const {installed, next} = compare(current, candidate, sha256);
  return {current: installed.build, available: next.build, protocol: '2.0', sha256: next.sha256};
}

function checkStartup(app) {
  const failure = () => new UpgradeError('新版启动检查失败，已恢复原应用。请检查配置并退出其他版本。');
  const result = run(join(app, 'Contents/MacOS/Orgbravo'), ['--check'], failure);
  if (!['已启动并关闭本次创建的企业乙服务。\n', '本机尚未配置企业乙设备。\n'].includes(result.stdout)) throw failure();
}

function acquireUpgradeLock(path) {
  if (process.platform !== 'darwin') throw incompatible();
  // Darwin 的 O_EXLOCK 随描述符释放。沿用原路径，与旧版的目录锁互斥。
  const exclusive = 0x20, noLinks = 0x20000000;
  const entry = () => lstatSync(path, {bigint: true, throwIfNoEntry: false});
  const valid = row => row.isFile() && row.uid === BigInt(process.getuid()) && row.nlink === 1n &&
    (row.mode & 0o7777n) === 0o600n && row.size === 0n;
  let fd;
  function ownsLock() {
    const held = fstatSync(fd, {bigint: true});
    const row = entry();
    return row?.dev === held.dev && row.ino === held.ino && valid(row);
  }
  try {
    accessSync(dirname(path), constants.W_OK | constants.X_OK);
    const prior = entry();
    if (prior && !valid(prior)) throw invalid();
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | exclusive | noLinks, 0o600);
    if (!ownsLock()) throw invalid();
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw new UpgradeError('应用目录不可写或正在更新，请核对后重试。', {cause: error});
  }
  return () => {
    try { if (ownsLock()) unlinkSync(path); }
    finally { closeSync(fd); }
  };
}

function transaction(current, action) {
  safePath(current);
  const prefix = join(dirname(current), '.orgbravo-' + hash(basename(current)).slice(0, 20));
  const release = acquireUpgradeLock(prefix + '.lock');
  try { return action(prefix + '.previous'); }
  finally { release(); }
}

function previous(backup, current) {
  const folder = privateEntry(backup);
  if (!folder.isDirectory() || folder.mode & 0o077 || readdirSync(backup).sort().join() !== 'previous.app,receipt') {
    throw recoveryError();
  }
  const receipt = join(backup, 'receipt');
  const info = privateEntry(receipt);
  if (!info.isFile() || info.size !== 129 || info.mode & 0o077) throw recoveryError();
  const [expected, prior] = readFileSync(receipt, 'utf8').split('\n');
  const saved = join(backup, 'previous.app');
  const old = inspect(saved);
  if (old.sha256 !== prior || !digestPattern.test(expected) || current &&
      (current.sha256 !== expected || old.team !== current.team || old.order >= current.order)) throw recoveryError();
  return {saved, old};
}

export function applyUpgrade({current, candidate, sha256}) {
  return transaction(current, backup => {
    const {installed, next} = compare(current, candidate, sha256);
    const hasBackup = !!stat(backup);
    if (hasBackup) previous(backup, installed);
    const work = mkdtempSync(join(dirname(current), '.orgbravo-update-'));
    const stage = join(work, 'next.app');
    const prior = join(work, 'prior');
    const saved = join(backup, 'previous.app');
    try {
      if (next.team) run('/usr/bin/ditto', [candidate, stage], invalid);
      else cpSync(candidate, stage, {recursive: true, force: false, errorOnExist: true});
      if (inspect(stage).sha256 !== next.sha256 || applicationDigest(current) !== installed.sha256) throw untrusted();
      if (hasBackup) renameSync(backup, prior);
      try {
        mkdirSync(backup, {mode: 0o700});
        writeFileSync(join(backup, 'receipt'), next.sha256 + '\n' + installed.sha256, {mode: 0o600, flag: 'wx', flush: true});
        renameSync(current, saved);
        renameSync(stage, current);
        if (inspect(current).sha256 !== next.sha256) throw untrusted();
        checkStartup(current);
      } catch (error) {
        if (stat(saved)) {
          if (stat(current)) renameSync(current, stage);
          renameSync(saved, current);
        }
        rmSync(backup, {recursive: true, force: true});
        if (hasBackup) renameSync(prior, backup);
        throw error;
      }
      return {build: next.build, previous: installed.build};
    } finally { rmSync(work, {recursive: true, force: true}); }
  });
}

export function rollbackUpgrade({current}) {
  return transaction(current, backup => {
    if (!stat(backup)) throw recoveryError();
    const installed = stat(current) ? inspect(current) : null;
    const {saved, old} = previous(backup, installed);
    const config = join(homedir(), '.local/share/ai-ocean-public/2.0/client.json');
    if (old.order < buildOrder('2.1.26') && stat(config)) {
      const {readClientConfig} = createRequire(import.meta.url)('../src/orgbravo/client-config.mjs');
      if (readClientConfig(config).storageBinding) throw incompatible();
    }
    const removed = join(backup, 'replaced.app');
    if (installed) renameSync(current, removed);
    try {
      renameSync(saved, current);
      if (inspect(current).sha256 !== old.sha256) throw untrusted();
    } catch (error) {
      if (stat(current)) renameSync(current, saved);
      if (installed) renameSync(removed, current);
      throw error;
    }
    rmSync(backup, {recursive: true});
    return {build: old.build};
  });
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const flag = {type: 'boolean'}, path = {type: 'string'};
  const {values, tokens} = parseArgs({args, tokens: true, options: {
    check: flag, install: flag, rollback: flag, current: path, candidate: path, sha256: path,
  }});
  if (tokens.length !== Object.keys(values).length || !values.current ||
      [values.check, values.install, values.rollback].filter(Boolean).length !== 1 ||
      (values.rollback ? tokens.length !== 2 : !values.candidate)) throw new UpgradeError(usage);
  const operation = values.check ? checkUpgrade : values.install ? applyUpgrade : rollbackUpgrade;
  console.log(JSON.stringify(operation(values)));
}

if (import.meta.main) {
  process.umask(0o077);
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof UpgradeError ? error.message : '更新操作失败，请检查参数、应用目录和权限。');
    process.exitCode = 1;
  }
}
