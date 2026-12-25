import {createPrivateKey, createPublicKey, sign} from 'node:crypto';
import {constants} from 'node:fs';
import {link, lstat, mkdtemp, open, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {parseArgs} from 'node:util';
import {updatePublicKey} from './orgbravo-update-key.mjs';
import {channelFor, unpackArchive, verifyManifest} from './orgbravo-update-package.mjs';
import {applicationDigest, inspect} from './orgbravo-upgrade.mjs';

const usage = 'node scripts/orgbravo-sign-update.mjs --directory 构建目录绝对路径 --key 私钥绝对路径 --notes "更新说明"';
class SigningError extends Error {}

async function signingKey(path, directory) {
  const failure = new SigningError('请提供发布目录外、仅当前用户可读的 Ed25519 PKCS#8 私钥，权限须为 0400 或 0600。');
  if ((await realpath(path)).startsWith(directory + '/')) throw failure;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > 4096 ||
        ![0o400, 0o600].includes(stat.mode & 0o7777)) throw failure;
    const pem = await file.readFile();
    if (!/^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----(?:\r?\n)?$/u.test(pem.toString())) {
      throw failure;
    }
    const key = createPrivateKey({key: pem, type: 'pkcs8', format: 'pem'});
    if (key.asymmetricKeyType !== 'ed25519' ||
        createPublicKey(key).export({type: 'spki', format: 'der'}).toString('base64') !== updatePublicKey) {
      throw new SigningError('私钥与企业乙更新公钥不匹配。');
    }
    return key;
  } finally { await file.close(); }
}

async function publish({directory: path, key, notes}) {
  const directory = await realpath(path);
  const privateKey = await signingKey(key, directory);
  const applications = (await readdir(directory)).filter(name => name.endsWith('.app'));
  if (applications.length !== 1) throw new SigningError('请确保构建目录中只有一个企业乙应用。');
  const app = join(directory, applications[0]);
  const {build, sha256} = inspect(app);
  const {application, target} = channelFor(build);
  const pinned = await readFile(new URL('./orgbravo-update-key.mjs', import.meta.url));
  if (application !== applications[0] ||
      !pinned.equals(await readFile(join(app, 'Contents/Resources/Desktop/scripts/orgbravo-update-key.mjs')))) {
    throw new SigningError('应用版本或内置更新公钥不匹配。');
  }
  const zip = join(directory, 'Orgbravo-' + build + '-macOS-arm64.zip');
  const work = await mkdtemp(join(directory, '.sign-'));
  try {
    const {candidate, zipSha256, size} = await unpackArchive(zip, work, build, null);
    if (applicationDigest(candidate) !== sha256) throw new SigningError('归档与同目录应用不一致。');
    const publishedAt = Date.now();
    const manifest = {target, build, notes, sha256, zipSha256, size, publishedAt};
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    const bytes = Buffer.from(JSON.stringify({...manifest, signature}));
    verifyManifest(bytes, updatePublicKey, publishedAt);
    const output = join(work, 'latest.json');
    await writeFile(output, bytes, {mode: 0o600, flag: 'wx', flush: true});
    await link(output, join(directory, 'latest.json'));
    console.log('已生成企业乙 ' + build + ' 更新清单 latest.json。');
  } finally { await rm(work, {recursive: true, force: true}); }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const string = {type: 'string'};
  const {tokens, values} = parseArgs({args, tokens: true, options: {directory: string, key: string, notes: string}});
  const {directory, key, notes} = values;
  if (tokens.length !== 3 || !directory || !isAbsolute(directory) || !key || !isAbsolute(key) ||
      notes === undefined || !(await lstat(directory)).isDirectory()) throw new SigningError(usage);
  await publish(values);
}

if (import.meta.main) {
  process.umask(0o077);
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof SigningError ? error.message : error.code === 'EEXIST' ?
      '已存在更新清单，请使用新的构建目录。' : '更新签名失败，请检查参数、发布密钥、应用、版本化 ZIP 和更新说明。');
    process.exitCode = 1;
  });
}
