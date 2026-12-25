import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {releaseBuild, releaseVersion} from '../src/orgbravo/version.mjs';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {applicationDigest, developerRequirement, nodeHash, nodeRequirement} from './orgbravo-upgrade.mjs';
import {desktopFiles, readSources, writeRelease} from './orgbravo-release-files.mjs';
import {unpackArchive} from './orgbravo-update-package.mjs';

const macScripts = ['mac-session', 'online', 'update-package', 'update-key'].map(name => 'scripts/orgbravo-' + name + '.mjs');
const swift = 'deploy/orgbravo-v2/mac/';
const commands = ['打开投放看板.command', '导入企业乙设备.command'];
const licenseHash = '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b';
const defaultBuilds = {'2.1': '2.1.32', '2.2': '2.2.1', '2.3': '2.3.0', '2.4': '2.4.0', '2.5': '2.5.0', '2.6': '2.6.1', '2.7': '2.7.0', '2.8': '2.8.0', '3.1': '3.1.0', '3.2': '3.2.0', '3.3': '3.3.1', '3.5': '3.5.1',
  '3.80': '3.80.0', '3.81': '3.81.0', '3.82': '3.82.0', '3.83': '3.83.1', '3.84': '3.84.1', '3.85': '3.85.1', '3.86': '3.86.0', '3.87': '3.87.0', [releaseVersion]: releaseBuild};
const bridgeArchives = new Map([
  ['2.2.2', {build: '2.2.1', size: 40646866, zipSha256: '298f06170d14d0216f6bba71b16d525fdb78f67dc1596ec4d0638ad901cab7e2'}],
  ['2.3.1', {build: '2.3.0', size: 40655643, zipSha256: 'c4c0e165d295761822ba0bb4e86f6951c1984237abfb981b51560f20d2a53da1'}],
  ['2.4.1', {build: '2.4.0', size: 40669286, zipSha256: '7391fba0364866b0f96477d660f3f95a6a9a7748d1d71c7c9b584375933df816'}],
  ['2.5.1', {build: '2.5.0', size: 40690272, zipSha256: 'dfd33102b3831ea726071309233e16503c76969a46873347ef1df0981ff8b080'}],
  ['2.6.2', {build: '2.6.1', size: 40698500, zipSha256: 'd8cf8e323358c7b15240af214bb3db3c40abf84e309c90f7503824229c058c8b'}],
  ['2.7.1', {build: '2.7.0', size: 40707109, zipSha256: 'a579221d51448f2069cf7979e5a21dd4afe744d886375bb224d821778bc60d6f'}],
]);
const usage = `node scripts/orgbravo-mac-build.mjs --out 新目录的绝对路径 [--version 2.0.2|2.1|2.1.x|2.2|2.2.x|2.3|2.3.x|2.4|2.4.x|2.5|2.5.x|2.6|2.6.x|2.7|2.7.x|2.8|2.8.x|3.1|3.1.x|3.2|3.2.x|3.3|3.3.x|3.5|3.5.x|3.80|3.80.x|3.81|3.81.x|3.82|3.82.x|3.83|3.83.x|3.84|3.84.x|3.85|3.85.x|3.86|3.86.x|3.87|3.87.x|3.88|3.88.x]
默认构建 ${releaseBuild}，仅做内部临时签名。3.1、3.2、3.3、3.5、3.80、3.81、3.82、3.83、3.84、3.85、3.86、3.87 和 3.88 支持本地手动升级。
过渡版须用 --bridge-from 指定已发布的原始 Mac ZIP 绝对路径。2.2.2 使用 2.2.1，2.3.1 使用 2.3.0，2.4.1 使用 2.4.0，2.5.1 使用 2.5.0，2.6.2 使用 2.6.1，2.7.1 使用 2.7.0。
内部连续构建可用 --module-cache 指定本次构建专用的私有 Swift 模块缓存目录。
正式发布须指定版本、--team-id 团队编号、--developer-id 签名身份、--keychain 专用钥匙串绝对路径、--notary-profile 公证配置名。
--check-signing 仅离线检查参数格式。--notarize 将使用指定身份签名并提交 Apple 公证。`;

function signingOptions(values) {
  const {'team-id': team, 'developer-id': identity, keychain, 'notary-profile': profile,
    'check-signing': offline, notarize} = values;
  if (![team, identity, keychain, profile, offline, notarize].some(value => value !== undefined)) return null;
  if (!values.version || !!offline === !!notarize || !/^[A-Z0-9]{10}$/u.test(team ?? '') ||
      !/^Developer ID Application: [^"\\\p{C}\p{Zl}\p{Zp}]{1,160} \([A-Z0-9]{10}\)$/u.test(identity ?? '') ||
      !identity.endsWith(' (' + team + ')') || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(profile ?? '') ||
      !keychain || !isAbsolute(keychain) || keychain === '/' || resolve(keychain) !== keychain ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(keychain)) {
    throw new BuildError('正式发布参数不完整或团队与签名身份不匹配，请检查签名身份、钥匙串、公证配置和发布选项。');
  }
  return {team, identity, keychain, profile, offline};
}

export function validBridgeOption(version, zip) {
  return bridgeArchives.has(version) ? typeof zip === 'string' && isAbsolute(zip) : zip === undefined;
}

export function specification(args) {
  const string = {type: 'string'};
  let parsed;
  const flag = {type: 'boolean'};
  try { parsed = parseArgs({args, tokens: true, options: {out: string, version: string, 'module-cache': string, 'bridge-from': string, 'team-id': string,
    'developer-id': string, keychain: string, 'notary-profile': string, 'check-signing': flag, notarize: flag}}); }
  catch { throw new BuildError(usage); }
  const {values, tokens} = parsed;
  const {out: path, version = releaseVersion, 'team-id': team, 'module-cache': moduleCache, 'bridge-from': zip} = values;
  const signing = signingOptions(values);
  if (!validBridgeOption(version, zip)) throw new BuildError(usage);
  const bridge = zip && {zip, ...bridgeArchives.get(version)};
  if (moduleCache !== undefined && (signing || !isAbsolute(moduleCache) || /[\p{C}\p{Zl}\p{Zp}]/u.test(moduleCache))) {
    throw new BuildError(usage);
  }
  if (tokens.length !== Object.keys(values).length || !(signing?.offline && path === undefined) &&
      (!path || !isAbsolute(path) || path === '/' ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(path) || path.split('/').some(part => part === '.' || part === '..')) ||
      !/^(?:2\.0\.2|(?:2\.[1-8]|3\.(?:[1235]|8[0-8]))(?:\.(?:0|[1-9]\d{0,3}))?)$/u.test(version)) throw new BuildError(usage);
  const display = version === '2.0.2' ? version : version.split('.').slice(0, 2).join('.');
  const build = defaultBuilds[version] ?? version;
  const name = '企业乙投放工作台 ' + display;
  const application = name + '.app';
  const archive = 'Orgbravo-' + version + '-macOS-arm64.zip';
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh-Hans</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleExecutable</key><string>Orgbravo</string>
  <key>CFBundleIdentifier</key><string>invalid.example.ai-ocean.orgbravo-v2-launcher</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleIconFile</key><string>Orgbravo.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${display}</string>
  <key>CFBundleVersion</key><string>${build}</string>
  <key>OrgbravoProtocol</key><string>2.0</string>${team ? '\n  <key>OrgbravoUpdateTeam</key><string>' + team + '</string>' : ''}
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
  return {path, application, archive, plist, signing, moduleCache, bridge, manual: display.startsWith('3.')};
}

class BuildError extends Error {}

function run(work, executable, args, failure) {
  const env = {HOME: work, CFFIXED_USER_HOME: work, TMPDIR: executable === '/usr/bin/swiftc' ? './' : work, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'};
  const result = spawnSync(executable, args, {cwd: work, env, timeout: args[0] === 'notarytool' ? 1_200_000 : executable === '/usr/bin/swiftc' ? 600_000 : 180_000,
    killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024 * 1024});
  if (result.status !== 0) throw new BuildError(failure);
  return result.stdout;
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkedFile(path, expected) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o022 || stat.size > 128 * 1024 * 1024 ||
      realpathSync(path) !== path) throw new BuildError('Node 或 LICENSE 的文件类型、路径或权限无效。');
  const bytes = readFileSync(path);
  if (digest(bytes) !== expected) throw new BuildError('Node 或 LICENSE 与指定的官方发行版不一致。');
  return bytes;
}

function verifyNode(work, file) {
  run(work, '/usr/bin/codesign', ['--verify', '--strict', '-R=' + nodeRequirement, file], 'Node.js Foundation 签名校验失败。');
}

function installRuntime(work, contents) {
  const source = process.execPath;
  const license = join(dirname(source), '..', 'LICENSE');
  const runtime = join(contents, 'Helpers/node');
  const binary = checkedFile(source, nodeHash);
  const text = checkedFile(license, licenseHash);
  verifyNode(work, source);
  writeFileSync(runtime, binary, {flag: 'wx', mode: 0o700});
  writeFileSync(join(contents, 'Resources/LICENSE'), text, {flag: 'wx', mode: 0o600});
  verifyNode(work, runtime);
}

function compile(work, source, output, moduleCache) {
  run(work, '/usr/bin/swiftc', ['-swift-version', '6', '-Osize', '-warnings-as-errors', '-target', 'arm64-apple-macosx14.0',
    '-module-cache-path', moduleCache, '-file-prefix-map', work + '=.', source, '-o', output],
    '编译 ' + source + ' 失败，请检查 Swift 工具链和 macOS SDK。');
}

function buildNative(work, contents, sources, plist, moduleCache) {
  for (const file of ['main.swift', 'Icon.swift']) {
    writeFileSync(join(work, file), sources.get(swift + file), {flag: 'wx'});
  }
  writeFileSync(join(contents, 'Info.plist'), plist, {flag: 'wx'});
  compile(work, 'main.swift', join(contents, 'MacOS/Orgbravo'), moduleCache);
  const icon = join(work, 'Icon');
  const images = join(work, 'Orgbravo.iconset');
  compile(work, 'Icon.swift', icon, moduleCache);
  mkdirSync(images);
  run(work, icon, [images], '绘制应用图标失败。');
  run(work, '/usr/bin/iconutil', ['-c', 'icns', images, '-o', join(contents, 'Resources/Orgbravo.icns')], '生成应用图标失败。');
}

async function bridgeFiles(work, archive, sources) {
  const folder = mkdtempSync(join(work, 'base-'));
  const {candidate} = await unpackArchive(archive.zip, folder, archive.build, archive).catch(() => {
    throw new BuildError(`过渡版须使用已发布的原始 ${archive.build} Mac ZIP，请核对路径、文件大小和 SHA-256。`);
  });
  const base = join(candidate, 'Contents/Resources/Desktop');
  const files = new Map();
  for (const entry of readdirSync(base, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files.set(relative(base, file), readFileSync(file));
  }
  for (const path of [...macScripts, 'scripts/orgbravo-upgrade.mjs']) files.set(path, sources.get(path));
  return [...files];
}

async function packageDesktop(work, contents, sources, bridge, manual) {
  const entries = bridge ? await bridgeFiles(work, bridge, sources) : await desktopFiles(sources);
  const scripts = manual ? ['scripts/orgbravo-mac-session.mjs'] : macScripts;
  if (!bridge) for (const path of [...commands, ...scripts]) entries.push([path, sources.get(path)]);
  await writeRelease(join(contents, 'Resources/Desktop'), entries);
  return entries.map(([path, bytes]) => ['Resources/Desktop/' + path, digest(bytes)]);
}

function verifyBundle(work, app, files) {
  const contents = join(app, 'Contents');
  const root = readdirSync(app, {withFileTypes: true});
  if (root.length !== 1 || root[0].name !== 'Contents' || !root[0].isDirectory()) throw new BuildError('应用包目录结构异常。');
  const expected = new Set(files.keys());
  for (const path of files.keys()) {
    for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) expected.add(folder);
  }
  for (const entry of readdirSync(contents, {recursive: true, withFileTypes: true})) {
    const file = join(entry.parentPath, entry.name);
    const path = relative(contents, file);
    const stat = lstatSync(file);
    if (!expected.delete(path)) throw new BuildError('应用包文件清单异常。');
    if (!files.has(path)) {
      if (!stat.isDirectory()) throw new BuildError('应用包目录结构异常。');
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1) throw new BuildError('应用包包含非普通文件或硬链接。');
    const bytes = readFileSync(file);
    const hash = digest(bytes);
    if (files.get(path) && hash !== files.get(path)) throw new BuildError('应用文件内容与发布清单不一致。');
    files.set(path, hash);
    if (path !== 'Helpers/node' && ['/Users/', '/private/tmp/', '/var/folders/', work].some(value => bytes.includes(value))) {
      throw new BuildError('应用包包含本机构建路径。');
    }
  }
  if (expected.size) throw new BuildError('应用包缺少必要文件。');
  run(work, '/usr/bin/codesign', ['--verify', '--deep', '--strict', app], '应用签名校验失败。');
  verifyNode(work, join(contents, 'Helpers/node'));
}

function sign(work, app, signing) {
  if (!signing) {
    run(work, '/usr/bin/codesign', ['--sign', '-', '--force', '--timestamp=none', app], '应用本地签名失败。');
    return;
  }
  const {identity, keychain, team} = signing;
  run(work, '/usr/bin/codesign', ['--sign', identity, '--keychain', keychain, '--force', '--options', 'runtime',
    '--timestamp', app], 'Developer ID 签名失败，请核对发布身份和凭据。');
  run(work, '/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + developerRequirement(team), app],
    'Developer ID 签名或团队校验失败。');
}

function signedArchive(work, app, zip) {
  run(work, '/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip], '创建签名归档失败。');
}

function checkTicket(work, app, team) {
  run(work, '/usr/bin/xcrun', ['stapler', 'validate', app], '公证票据验证失败。');
  run(work, '/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + developerRequirement(team) + ' and notarized', app],
    '正式签名或公证状态验证失败。');
}

function notarize(work, app, zip, {team, profile, keychain}) {
  const submission = join(work, 'submission.zip');
  signedArchive(work, app, submission);
  const response = run(work, '/usr/bin/xcrun', ['notarytool', 'submit', submission, '--keychain-profile', profile,
    '--keychain', keychain, '--wait', '--timeout', '15m', '--output-format', 'json'], '提交公证失败或等待超时，请先核对本次公证记录。');
  if (JSON.parse(response).status !== 'Accepted') throw new BuildError('Apple 公证尚未通过。');
  run(work, '/usr/bin/xcrun', ['stapler', 'staple', app], '附加公证票据失败。');
  checkTicket(work, app, team);
  signedArchive(work, app, zip);
}

async function build(work, {application, archive, plist, signing, moduleCache, bridge, manual}) {
  const app = join(work, application);
  const contents = join(app, 'Contents');
  for (const folder of [app, contents, ...['MacOS', 'Helpers', 'Resources'].map(path => join(contents, path))]) {
    mkdirSync(folder);
  }
  installRuntime(work, contents);
  const sources = await readSources([swift + 'main.swift', swift + 'Icon.swift', ...macScripts, ...commands]);
  const desktop = await packageDesktop(work, contents, sources, bridge, manual);
  buildNative(work, contents, sources, plist, moduleCache ?? join(work, 'modules'));
  sign(work, app, signing);
  const files = new Map([...desktop, ['Helpers/node', nodeHash], ['Resources/LICENSE', licenseHash],
    ['Info.plist', digest(plist)], ['MacOS/Orgbravo', null], ['Resources/Orgbravo.icns', null], ['_CodeSignature/CodeResources', null]]);
  verifyBundle(work, app, files);
  const zip = join(work, archive);
  if (signing) notarize(work, app, zip, signing);
  else run(work, '/usr/bin/tar', ['--format=zip', '--options', 'zip:hdrcharset=UTF-8', '--no-mac-metadata', '--no-acls',
    '--no-xattrs', '--uid', '0', '--gid', '0', '-cf', zip, application], '创建归档失败。');
  const extracted = join(work, 'extracted');
  run(work, '/usr/bin/ditto', ['-x', '-k', zip, extracted], '解压归档失败。');
  if (readdirSync(extracted).length !== 1) throw new BuildError('归档包含额外目录。');
  verifyBundle(work, join(extracted, application), files);
  if (signing) checkTicket(work, join(extracted, application), signing.team);
  return digest(readFileSync(zip));
}

function reserve(path) {
  try {
    const output = join(realpathSync(dirname(path)), basename(path));
    mkdirSync(output, {mode: 0o700});
    return output;
  } catch (error) {
    if (error.code === 'EEXIST') throw new BuildError('输出路径已存在，请指定新目录。');
    throw new BuildError('无法新建输出目录，请检查父目录和写入权限。');
  }
}

function publish(work, output, {application, archive, signing}) {
  const zip = join(output, archive);
  const app = join(output, application);
  mkdirSync(app);
  try {
    if (signing) {
      run(work, '/usr/bin/ditto', [join(work, application), app], '复制正式签名应用失败。');
      checkTicket(work, app, signing.team);
    } else {
      cpSync(join(work, application, 'Contents'), join(app, 'Contents'), {recursive: true, force: false, errorOnExist: true});
    }
    copyFileSync(join(work, archive), zip, constants.COPYFILE_EXCL);
  } catch (error) {
    rmSync(app, {recursive: true, force: true});
    throw error;
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const options = specification(args);
  const {path, application, archive, signing, moduleCache} = options;
  if (moduleCache) {
    const directory = lstatSync(moduleCache, {throwIfNoEntry: false});
    if (!directory?.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o077 ||
        realpathSync(moduleCache) !== moduleCache) throw new BuildError('请指定当前用户独占的 Swift 模块缓存目录。');
  }
  if (signing?.offline) return console.log('正式签名与公证参数格式检查通过。');
  if (signing) {
    const file = lstatSync(signing.keychain, {throwIfNoEntry: false});
    if (!file?.isFile() || file.nlink !== 1 || file.uid !== process.getuid() || file.mode & 0o077 ||
        realpathSync(signing.keychain) !== signing.keychain) throw new BuildError('缺少指定的私有发布凭据。');
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || process.version !== 'v24.24.0') {
    throw new BuildError('构建需要 Apple 芯片 Mac。请用官方 arm64 Node.js 24.24.0 的 bin/node 执行构建脚本。');
  }
  process.umask(0o077);
  const output = reserve(resolve(path));
  let work;
  let published = false;
  try {
    work = mkdtempSync(join(output, '.orgbravo-mac-'));
    const hash = await build(work, options);
    const checksum = applicationDigest(join(work, application));
    publish(work, output, options);
    published = true;
    console.log(application + '  SHA-256 ' + checksum + '\n' + archive + '  SHA-256 ' + hash);
  } finally {
    if (work) rmSync(work, {recursive: true, force: true});
    if (!published) rmdirSync(output);
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof BuildError ? error.message : '构建失败，请检查源文件、磁盘空间和目录权限。');
    process.exitCode = 1;
  });
}
