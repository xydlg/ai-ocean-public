import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {specification} from '../scripts/orgalpha-mac-build.mjs';
import {menuStatus} from '../scripts/orgalpha-mac-session.mjs';
import {prepareDownload, skipBuild} from '../scripts/orgalpha-online.mjs';
import {updatePublicKey} from '../scripts/orgalpha-update-key.mjs';
import {application, channelFor, maxManifest, maxZip, target, unpackArchive, verifyManifest} from '../scripts/orgalpha-update-package.mjs';
import {buildOrder} from '../scripts/orgalpha-upgrade.mjs';
import {centerConnection} from '../src/orgalpha/client-config.mjs';
import {legacyClientStatus} from '../src/orgalpha/update-idle.mjs';
import {releaseBuild, releaseVersion} from '../src/orgalpha/version.mjs';

const run = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pair = () => {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const der = publicKey.export({format: 'der', type: 'spki'});
  return {privateKey, publicKey: der.toString('base64'), hash: digest(der)};
};
async function temporary(t) {
  const home = await mkdtemp(join(import.meta.dirname, '28-updates-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  return home;
}

test('企业甲 2.8 构建与旧版排序，拒绝未发布系列和共用更新公钥', () => {
  const builds = ['2.2.1', '2.7.0', '2.7.9999', '2.8.0', '2.8.9', '2.8.10', '2.8.9999'];
  for (let i = 1; i < builds.length; i++) assert.ok(buildOrder(builds[i]) > buildOrder(builds[i - 1]));
  for (const invalid of ['2.2.2', '2.6.1', '2.8', '2.8.01', '2.8.10000', '2.8.0-beta', '2.9.0']) {
    assert.throws(() => buildOrder(invalid));
    assert.throws(() => channelFor(invalid));
  }
  const args = ['--desktop', 'Desktop', '--out', 'Mac'];
  const manual = specification(args);
  assert.equal(manual.build, releaseBuild);
  assert.equal(manual.application, `企业甲投放工作台 ${releaseVersion}.app`);
  assert.equal(manual.archive, `Orgalpha-${releaseBuild}-macOS-arm64.zip`);
  assert.match(manual.plist, /<key>OrgalphaUpdateMode<\/key><string>manual<\/string>/u);
  assert.equal(updatePublicKey, null);
  assert.throws(() => specification([...args, '--version', '2.7.0']));
  const owner = pair(), other = pair();
  const update = ['--update-public-key', owner.publicKey], exclude = ['--excluded-key-sha256', other.hash];
  assert.throws(() => specification([...args, ...update, ...exclude]));
  assert.throws(() => channelFor(releaseBuild));
  const legacy = [...args, '--version', '2.8.0'];
  const offline = specification(legacy);
  assert.equal(offline.build, '2.8.0');
  assert.equal(offline.application, application);
  assert.equal(offline.archive, 'Orgalpha-2.8.0-macOS-arm64.zip');
  assert.match(offline.plist, /<key>OrgalphaUpdateMode<\/key><string>manual<\/string>/u);
  const signed = specification([...legacy, ...update, ...exclude]);
  assert.match(signed.plist, /<key>OrgalphaUpdateMode<\/key><string>signed<\/string>/u);
  assert.equal(signed.updateKey, owner.publicKey);
  for (const wrong of [update, exclude, [...update, '--excluded-key-sha256', owner.hash],
    ['--update-public-key', other.publicKey, ...exclude], ['--update-public-key', 'invalid', ...exclude]]) {
    assert.throws(() => specification([...legacy, ...wrong]), /独立/u);
  }
});

test('真实 Ed25519 签名绑定公司、平台、版本和清单字节', () => {
  const owner = pair(), other = pair(), now = Date.now();
  const record = {target, build: '2.8.12', notes: '企业甲更新', sha256: digest('app'), zipSha256: digest('zip'),
    size: 98, publishedAt: now};
  const signed = manifest => {
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), owner.privateKey).toString('base64');
    return Buffer.from(JSON.stringify({...manifest, signature}));
  };
  const original = signed(record);
  const verify = bytes => verifyManifest(bytes, owner.publicKey, now);
  assert.deepEqual(verify(original), record);
  assert.equal(channelFor(record.build).manifest, 'latest-2.8.json');
  assert.throws(() => verifyManifest(original, other.publicKey, now));
  for (const change of [{target: 'orgbravo-2.8-macOS-arm64'}, {target: 'orgalpha-2.8-Windows-x64'}, {build: '2.7.9'},
    {size: maxZip + 1}, {size: 0}, {notes: '更新\n说明'}, {notes: '顶'.repeat(171)}, {publishedAt: now + 300001},
    {publishedAt: now - 366 * 86400000}, {url: 'https://example.invalid/'}]) {
    assert.throws(() => verify(signed({...record, ...change})));
  }
  for (const bytes of [Buffer.alloc(maxManifest + 1), Buffer.from(original.toString().replace('2.8.12', '2.8.13')),
    Buffer.from(original.toString() + '\n'), Buffer.from(original.toString().replace('企业甲更新', '更改'))]) {
    assert.throws(() => verify(bytes));
  }
});

test('未启用公钥时禁止下载，跳过版本仅写入企业甲私有目录，拒绝其他中心和保留端口', async t => {
  const home = await temporary(t);
  const data = join(home, '.local/share/ai-ocean-public/orgalpha/2.0');
  await mkdir(data, {recursive: true, mode: 0o700});
  const token = randomBytes(32).toString('base64url');
  assert.throws(() => centerConnection('https://127.0.0.1/orgbravo/v2/', token));
  for (const port of [4328, 4338]) {
    const url = 'http://127.0.0.1:' + port;
    assert.equal((await legacyClientStatus(url)).unknown, true);
    assert.equal((await menuStatus(url, new AbortController().signal)).issue, 'center');
  }
  const config = {centerUrl: 'https://127.0.0.1/orgalpha/v2/', token};
  await assert.rejects(prepareDownload({current: home, build: '2.8.0', config, home, manual: true}), /未通过核验/u);
  await skipBuild(home, '2.7.0');
  assert.deepEqual(await readdir(data), []);
  await skipBuild(home, '2.8.1');
  assert.equal(await readFile(join(data, 'mac-updates/skipped'), 'utf8'), '2.8.1');
  assert.deepEqual(await readdir(join(home, '.local/share/ai-ocean-public')), ['orgalpha']);
});

test('真实 ZIP 解包前核对长度、摘要、应用名称及符号链接', async t => {
  const home = await temporary(t);
  const zip = join(home, 'archive.zip');
  const contents = join(home, application, 'Contents');
  await mkdir(contents, {recursive: true, mode: 0o700});
  await writeFile(join(contents, 'Info.plist'), 'test', {mode: 0o600});
  const create = name => run('/usr/bin/tar', ['--format=zip', '--options', 'zip:hdrcharset=UTF-8', '--no-mac-metadata',
    '--no-acls', '--no-xattrs', '--uid', '0', '--gid', '0', '-cf', zip, name],
  {cwd: home, env: {HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', LC_ALL: 'en_US.UTF-8'}});
  await create(application);
  const bytes = await readFile(zip);
  const expected = {size: bytes.length, zipSha256: digest(bytes)};
  const unpack = async receipt => unpackArchive(zip, await mkdtemp(join(home, 'unpack-')), '2.8.1', receipt);
  assert.equal((await unpack(expected)).zipSha256, expected.zipSha256);
  await assert.rejects(unpack({...expected, size: bytes.length + 1}));
  await assert.rejects(unpack({...expected, zipSha256: digest('wrong')}));
  await symlink('Info.plist', join(contents, 'link'));
  await create(application);
  await assert.rejects(unpack(null));
  await mkdir(join(home, '其他应用.app'));
  await create('其他应用.app');
  await assert.rejects(unpack(null));
});
