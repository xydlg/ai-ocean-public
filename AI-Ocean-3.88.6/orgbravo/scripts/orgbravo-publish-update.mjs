import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, openSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {parseArgs} from 'node:util';
import {validBridgeOption} from './orgbravo-mac-build.mjs';
import {buildPattern, maxManifest, verifyManifest} from './orgbravo-update-package.mjs';

const usage = `node scripts/orgbravo-publish-update.mjs --version 2.1.x|2.2.x|2.3.x|2.4.x|2.5.x|2.6.x|2.7.x|2.8.x --out 新目录绝对路径 --notes '更新日志' [--publish]
过渡版须用 --bridge-from 指定已发布的原始 Mac ZIP 绝对路径。2.2.2 使用 2.2.1，2.3.1 使用 2.3.0，2.4.1 使用 2.4.0，2.5.1 使用 2.5.0，2.6.2 使用 2.6.1，2.7.1 使用 2.7.0。
node scripts/orgbravo-publish-update.mjs --directory 已签名目录绝对路径 --publish`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function options(args) {
  const string = {type: 'string'};
  let parsed;
  try {
    parsed = parseArgs({args, tokens: true, options: {
      version: string, out: string, notes: string, directory: string, 'bridge-from': string, publish: {type: 'boolean'},
    }});
  } catch { throw new Error(usage); }
  const {values, tokens} = parsed;
  const {version, out, notes, directory, publish, 'bridge-from': bridge} = values;
  if (!validBridgeOption(version, bridge)) throw new Error(usage);
  const path = directory ?? out;
  if (tokens.length !== Object.keys(values).length || !path || !isAbsolute(path) || path === '/' ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(path) || path.split('/').some(part => part === '.' || part === '..')) throw new Error(usage);
  if (directory) {
    if (!publish || tokens.length !== 2) throw new Error(usage);
  } else if (!buildPattern.test(version) || !notes?.trim() || Buffer.byteLength(notes) > 512 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(notes)) throw new Error(usage);
  return values;
}

function run(script, args) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, script), ...args], {stdio: 'inherit'});
  if (result.status !== 0) throw new Error(script + ' 执行失败，已停止发布。');
}

function readArtifact(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > limit) throw new Error('发布文件类型或大小异常。');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function signedUpload(directory, publicKey) {
  const bytes = readArtifact(join(directory, 'latest.json'), maxManifest);
  const {build, zipSha256, size} = verifyManifest(bytes, publicKey, Date.now());
  const zip = readArtifact(join(directory, 'Orgbravo-' + build + '-macOS-arm64.zip'), size);
  if (zip.length !== size || digest(zip) !== zipSha256) throw new Error('安装包与签名清单不一致。');
  return {build, length: bytes.length, sha256: digest(bytes), input: Buffer.concat([bytes, zip])};
}

function upload({length, sha256, input}) {
  const source = readFileSync(new URL('./orgbravo-publish-update.py', import.meta.url), 'utf8');
  const command = 'if [ "$(id -u)" = 0 ]; then set --; else set -- sudo -n; fi; ' +
    `exec "$@" /usr/bin/python3 -ISB -c '${source.replaceAll("'", "'\\''")}' ${length} ${sha256}`;
  const result = spawnSync('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', 'deploy.example.invalid', command],
  {input, stdio: ['pipe', 'inherit', 'inherit'], timeout: 600_000});
  if (result.status !== 0) throw new Error('未确认发布成功，可用 --directory 指定原签名目录并加 --publish 重试。');
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const {version, out, notes, directory, publish, 'bridge-from': bridge} = options(args);
  const {updatePublicKey} = await import('./orgbravo-update-key.mjs');
  if (!directory) {
    run('orgbravo-mac-build.mjs', ['--version', version, '--out', out, ...bridge ? ['--bridge-from', bridge] : []]);
    const key = join(homedir(), '.config/ai-ocean-public/orgbravo-updates/release.pem');
    run('orgbravo-sign-update.mjs', ['--directory', out, '--key', key, '--notes=' + notes]);
  }
  const release = signedUpload(directory ?? out, updatePublicKey);
  if (version && release.build !== version) throw new Error('清单与指定版本不一致。');
  if (publish) upload(release);
  else console.log('已在本地构建并验证 ' + release.build + '，未上传。');
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
