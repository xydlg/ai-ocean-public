import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmdirSync, rmSync, writeFileSync} from 'node:fs';
import {isUtf8} from 'node:buffer';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {applicationDigest, developerRequirement, identifier, nodeHash, nodeRequirement} from './orgalpha-upgrade.mjs';
import {buildPattern, checkReleaseKey, publicKeyModule} from './orgalpha-update-package.mjs';
import {desktopFiles, readSources, writeRelease} from './orgalpha-release-files.mjs';
import {releaseBuild} from '../src/orgalpha/version.mjs';

const root = resolve(import.meta.dirname, '..');
const session = 'scripts/orgalpha-mac-session.mjs';
const swift = 'deploy/orgalpha-v2/mac/';
const licenseHash = '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b';
const usage = `node tools/mac.mjs --desktop Desktop目录 --out 新输出目录 [--version 2.8.0|3.1.x|3.2.x|3.3.x|3.5.x|3.80.x|3.81.x|3.82.x|3.83.x|3.84.x|3.85.x|3.86.x|3.87.x|3.88.x]
默认构建企业甲 ${releaseBuild}，使用本地签名，3.1、3.2、3.3、3.5、3.80、3.81、3.82、3.83、3.84、3.85、3.86、3.87 和 3.88 支持手动更新。
2.8 启用在线更新须同时指定 --update-public-key 企业甲独立 Ed25519 公钥（SPKI DER 的 Base64）和 --excluded-key-sha256 其他公司公钥的 SPKI DER 摘要（小写十六进制）。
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

export function specification(args) {
  const string = {type: 'string'};
  let parsed;
  const flag = {type: 'boolean'};
  try { parsed = parseArgs({args, tokens: true, options: {out: string, desktop: string, version: string, 'module-cache': string, 'team-id': string,
    'update-public-key': string, 'excluded-key-sha256': string,
    'developer-id': string, keychain: string, 'notary-profile': string, 'check-signing': flag, notarize: flag}}); }
  catch { throw new BuildError(usage); }
  const {values, tokens} = parsed;
  const {out, desktop, version = releaseBuild, 'team-id': team, 'module-cache': cache} = values;
  const signing = signingOptions(values);
  const {'update-public-key': updateKey, 'excluded-key-sha256': excludedHash} = values;
  if (updateKey !== undefined || excludedHash !== undefined) {
    try { checkReleaseKey(updateKey, excludedHash); }
    catch { throw new BuildError('须提供企业甲独立的 Ed25519 更新公钥及其他公司的公钥摘要，禁止共用签名。'); }
  }
  const manual = !updateKey && /^3\.(?:[1235]|8[0-8])\.(?:0|[1-9]\d{0,3})$/u.test(version);
  if (tokens.length !== Object.keys(values).length || (!signing?.offline && (!out || !desktop)) ||
      !(manual || buildPattern.test(version)) || (cache !== undefined && (!cache || signing)) ||
      [out, desktop, cache].some(path => path !== undefined && (resolve(path) === '/' || /[\p{C}\p{Zl}\p{Zp}]/u.test(path)))) {
    throw new BuildError(usage);
  }
  const path = out && resolve(out);
  const moduleCache = cache && resolve(cache);
  const display = version.slice(0, version.lastIndexOf('.'));
  const build = version;
  const name = '企业甲投放工作台 ' + display;
  const application = name + '.app';
  const archive = 'Orgalpha-' + version + '-macOS-arm64.zip';
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh-Hans</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleExecutable</key><string>Orgalpha</string>
  <key>CFBundleIdentifier</key><string>${identifier}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleIconFile</key><string>Orgalpha.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${display}</string>
  <key>CFBundleVersion</key><string>${build}</string>
  <key>OrgalphaUpdateMode</key><string>${updateKey ? 'signed' : 'manual'}</string>
  <key>OrgalphaProtocol</key><string>2.0</string>${team ? '\n  <key>OrgalphaUpdateTeam</key><string>' + team + '</string>' : ''}
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
  return {path, desktop: desktop && resolve(desktop), application, archive, plist, signing, moduleCache, build, updateKey};
}

class BuildError extends Error {}

function run(work, executable, args, failure) {
  // Swift 驱动在 TMPDIR 的绝对路径含中文时会提前退出。
  const temp = executable === '/usr/bin/swiftc' ? './' : work;
  const env = {HOME: work, CFFIXED_USER_HOME: work, TMPDIR: temp, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'};
  const timeout = args[0] === 'notarytool' ? 1_200_000 : executable === '/usr/bin/swiftc' ? 600_000 : 180_000;
  const result = spawnSync(executable, args, {cwd: work, env, timeout,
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

function buildNative(work, contents, plist, moduleCache) {
  for (const file of ['main.swift', 'Icon.swift']) {
    writeFileSync(join(work, file), sourceFile(root, swift + file), {flag: 'wx'});
  }
  writeFileSync(join(contents, 'Info.plist'), plist, {flag: 'wx'});
  compile(work, 'main.swift', join(contents, 'MacOS/Orgalpha'), moduleCache);
  const icon = join(work, 'Icon');
  const images = join(work, 'Orgalpha.iconset');
  compile(work, 'Icon.swift', icon, moduleCache);
  mkdirSync(images);
  run(work, icon, [images], '绘制应用图标失败。');
  run(work, '/usr/bin/iconutil', ['-c', 'icns', images, '-o', join(contents, 'Resources/Orgalpha.icns')], '生成应用图标失败。');
}

const credential = /\b(?:access_?token|refresh_?token|token(?:Hash)?|client_?secret|password|api_?key|authorization)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/iu;

function sourceFile(directory, name) {
  const file = join(directory, name);
  const stat = lstatSync(file, {throwIfNoEntry: false});
  if (!stat?.isFile() || stat.nlink !== 1 || stat.mode & 0o022 || stat.size < 1 || stat.size > 2 * 1024 * 1024 ||
      realpathSync(file) !== file) throw new BuildError('发布文件缺失、路径或权限异常，请核对 ' + name);
  const bytes = readFileSync(file, {flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK});
  const text = bytes.toString();
  if (!isUtf8(bytes) || bytes.includes(0) || /企业乙|orgbravo/iu.test(text) || credential.test(text) || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(text)) {
    throw new BuildError('发布文件内容无效，请核对 ' + name);
  }
  return bytes;
}

async function packageDesktop(contents, desktop, updateKey) {
  const approved = await desktopFiles(await readSources([]));
  const entries = new Map();
  if (!lstatSync(desktop).isDirectory() || realpathSync(desktop) !== desktop) throw new BuildError('请指定真实 Desktop 目录。');
  for (const [name, expected] of approved) {
    if (!/^(?:src|support|scripts|skills)\/.+\.(?:m?js|css|html|md)$|^(?:打开投放看板|导入企业甲设备)\.command$/u.test(name) ||
        name === session || /^scripts\/orgalpha-(?:online|sign-|update-)/u.test(name)) {
      throw new BuildError('Desktop 依赖路径不符合发布要求，请检查 ' + name);
    }
    const bytes = sourceFile(desktop, name);
    if (!expected.equals(bytes)) throw new BuildError('Desktop 与当前企业甲发布源不一致，请核对 ' + name);
    entries.set(name, bytes);
  }
  for (const item of readdirSync(desktop, {recursive: true, withFileTypes: true})) {
    if (item.isDirectory()) continue;
    const name = relative(desktop, join(item.parentPath, item.name));
    if (!item.isFile() || !entries.has(name)) throw new BuildError('Desktop 中包含非发布文件，请检查 ' + name);
  }
  entries.set(session, sourceFile(root, session));
  if (updateKey) {
    for (const module of ['online', 'update-package']) {
      const path = 'scripts/orgalpha-' + module + '.mjs';
      entries.set(path, sourceFile(root, path));
    }
    entries.set('scripts/orgalpha-update-key.mjs', publicKeyModule(updateKey));
  }
  await writeRelease(join(contents, 'Resources/Desktop'), [...entries]);
  return [...entries].map(([path, bytes]) => ['Resources/Desktop/' + path, digest(bytes)]);
}

function checkLaunch(work, app, build) {
  const contents = join(app, 'Contents');
  const node = join(contents, 'Helpers/node');
  const desktop = join(contents, 'Resources/Desktop');
  const config = join(desktop, 'src/orgalpha/client-config.mjs');
  const verify = `const client = await import(process.argv[1]);
    if (client.productionCenter !== 'https://center.example.invalid/orgalpha/v2/' ||
        client.defaultPort !== 4329 || client.clientHost !== '127.0.0.1' ||
        client.clientRoot() !== process.env.HOME + '/.local/share/ai-ocean-public/orgalpha/2.0') process.exit(1);`;
  run(work, node, ['--input-type=module', '-e', verify, config], 'Desktop 的企业甲中心、端口或独立数据路径不正确。');
  const version = run(work, node, [join(desktop, 'scripts/orgalpha-release-launch.mjs'), '--version'], 'Desktop 加载失败。');
  const data = JSON.parse(version);
  if (data.version !== build.slice(0, build.lastIndexOf('.')) || data.build !== build || data.protocol !== '2.0') throw new BuildError('Desktop 协议或版本不一致。');
  const mcp = run(work, node, [join(desktop, 'scripts/orgalpha-mcp.mjs'), '--version'], 'MCP 加载失败。');
  if (mcp.trim() !== build) throw new BuildError('MCP 版本不一致。');
  const result = run(work, join(contents, 'MacOS/Orgalpha'), ['--check'], '应用启动检查失败。');
  if (result.trim() !== '本机尚未配置企业甲设备。') throw new BuildError('工作台未在空白用户目录中启动。');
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

async function build(work, {application, archive, plist, signing, moduleCache, desktop, updateKey, build: version}) {
  const app = join(work, application);
  const contents = join(app, 'Contents');
  for (const folder of [app, contents, ...['MacOS', 'Helpers', 'Resources'].map(path => join(contents, path))]) {
    mkdirSync(folder);
  }
  const files = new Map(await packageDesktop(contents, desktop, updateKey));
  installRuntime(work, contents);
  buildNative(work, contents, plist, moduleCache ?? join(work, 'modules'));
  sign(work, app, signing);
  files.set('Helpers/node', nodeHash).set('Resources/LICENSE', licenseHash).set('Info.plist', digest(plist));
  for (const path of ['MacOS/Orgalpha', 'Resources/Orgalpha.icns', '_CodeSignature/CodeResources']) files.set(path, null);
  verifyBundle(work, app, files);
  checkLaunch(work, app, version);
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
  if (path === options.desktop || path.startsWith(options.desktop + '/')) throw new BuildError('请选择 Desktop 以外的输出目录。');
  const output = reserve(path);
  let work;
  let published = false;
  try {
    work = mkdtempSync(join(output, '.orgalpha-mac-'));
    const hash = await build(work, options);
    const checksum = applicationDigest(join(work, application));
    publish(work, output, options);
    published = true;
    const signature = signing ? 'Developer ID 签名及公证通过' : '本地签名，未经 Apple 公证';
    const update = options.updateKey ? '已内置企业甲独立更新公钥' : '仅支持手动更新';
    console.log(signature + '，' + update + '。\n' + application + '  SHA-256 ' + checksum + '\n' + archive + '  SHA-256 ' + hash);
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
