import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {signedUpload} from '../scripts/orgbravo-publish-update.mjs';

const entry = join(import.meta.dirname, '../scripts/orgbravo-publish-update.mjs');
const receiver = `import os, runpy, sys
from pathlib import Path
os.umask(0o077)
publish = runpy.run_path(sys.argv[1])["publish"]
print(publish(Path(sys.argv[2]), sys.stdin.buffer, int(sys.argv[3]), sys.argv[4]))`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const archive = build => 'Orgbravo-' + build + '-macOS-arm64.zip';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'orgbravo-publish-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const key = publicKey.export({format: 'der', type: 'spki'}).toString('base64');
  const base = join(root, 'server');
  const folder = join(base, 'orgbravo/mac');
  const hidden = join(base, '.private');

  function release(build, notes, target = 'orgbravo-' + build.slice(0, 3) + '-macOS-arm64') {
    const file = join(root, archive(build));
    execFileSync('python3', ['-ISB', '-c', `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr(zipfile.ZipInfo("version.txt"), sys.argv[2])`, file, build]);
    const zip = readFileSync(file);
    const manifest = {target, build, notes, sha256: digest(build), zipSha256: digest(zip),
      size: zip.length, publishedAt: Date.now()};
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    const bytes = Buffer.from(JSON.stringify({...manifest, signature}));
    writeFileSync(join(root, 'latest.json'), bytes);
    return {...signedUpload(root, key), zip, bytes};
  }

  async function publish({length, sha256, input}) {
    const child = spawn('python3', ['-ISB', '-c', receiver, entry.replace(/\.mjs$/u, '.py'), base, String(length), sha256]);
    let message = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { message += data; });
    child.stdin.end(input);
    const [status] = await once(child, 'close');
    if (status !== 0) throw new Error(message);
    return message.trim();
  }

  return {root, folder, hidden, release, publish, key};
}

test('构建与上传参数互斥，上传前验证签名和 ZIP 摘要', t => {
  const {root, key, release} = setup(t);
  const item = release('2.1.16', '测试');
  for (const args of [['--directory', root], ['--directory', root, '--publish', '--out', root],
    ['--directory', root, '--publish', '--publish'], ['--directory', '.', '--publish'],
    ['--version', '2.1', '--out', root, '--notes', '测试'], ['--version', '2.1.16', '--out', root, '--notes', '  '],
    ['--version', '2.2.2', '--out', root, '--notes', '缺少原包'],
    ['--version', '2.3.1', '--out', root, '--notes', '缺少原包'],
    ['--version', '2.3.1', '--out', root, '--notes', '相对路径', '--bridge-from', '2.3.0.zip'],
    ['--version', '2.4.1', '--out', root, '--notes', '缺少原包'],
    ['--version', '2.4.1', '--out', root, '--notes', '相对路径', '--bridge-from', '2.4.0.zip'],
    ['--version', '2.5.1', '--out', root, '--notes', '缺少原包'],
    ['--version', '2.5.1', '--out', root, '--notes', '相对路径', '--bridge-from', '2.5.0.zip'],
    ['--version', '2.6.0', '--out', root, '--notes', '错误版本', '--bridge-from', root],
    ['--version', '2.6.2', '--out', root, '--notes', '缺少原包'],
    ['--version', '2.6.2', '--out', root, '--notes', '相对路径', '--bridge-from', '2.6.1.zip'],
    ['--version', '2.7.0', '--out', root, '--notes', '错误版本', '--bridge-from', root],
    ['--version', '2.9.0', '--out', root, '--notes', '尚未支持的渠道'],
    ['--version', '2.5.0', '--out', root, '--notes', '错误版本', '--bridge-from', root],
    ['--version', '2.4.0', '--out', root, '--notes', '错误版本', '--bridge-from', root],
    ['--version', '2.3.0', '--out', root, '--notes', '错误版本', '--bridge-from', root]]) {
    const result = spawnSync(process.execPath, [entry, ...args], {encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--version 2\.1\.x/u);
  }
  const changed = Buffer.from(item.zip);
  changed[changed.length - 1] ^= 1;
  writeFileSync(join(root, archive(item.build)), changed);
  assert.throws(() => signedUpload(root, key), /安装包与签名清单不一致/u);
  writeFileSync(join(root, 'latest.json'), item.bytes.toString().replace('测试', '篡改'));
  assert.throws(() => signedUpload(root, key), /签名验证失败/u);
});

test('3.80 至 3.88 仅支持手动升级，正确签名也不能进入 2.x 自动更新渠道', t => {
  const {release} = setup(t);
  assert.equal(release('2.8.0', '自动更新').build, '2.8.0');
  for (const version of ['3.80', '3.81', '3.82', '3.83', '3.84', '3.85', '3.86', '3.87', '3.88']) {
    for (const channel of [version, '2.8']) {
      assert.throws(() => release(version + '.0', '手动升级', `orgbravo-${channel}-macOS-arm64`), /签名验证失败/u);
    }
  }
});

test('拒绝摘要不符和中断的上传，保留旧包及前一份清单，禁止降级及同版本替换', async t => {
  const {folder, hidden, release, publish} = setup(t);
  const first = release('2.1.9', '首次');
  const next = release('2.1.10', '下一个版本');
  const latest = join(folder, 'latest.json');
  await publish(first);
  for (const index of [0, next.length]) {
    const input = Buffer.from(next.input);
    input[index] ^= 1;
    await assert.rejects(publish({...next, input}), /摘要不一致/u);
  }
  await assert.rejects(publish({...next, input: next.input.subarray(0, -1)}), /上传中断/u);
  await assert.rejects(publish({...next, input: Buffer.concat([next.input, Buffer.from('x')])}), /超过清单大小/u);
  assert.deepEqual(readFileSync(latest), first.bytes);
  assert.deepEqual(readdirSync(hidden), ['publish.lock']);
  assert.deepEqual(readdirSync(folder).sort(), [archive(first.build), 'latest.json']);
  const opened = statSync(latest).ino;
  const nextPath = join(folder, archive(next.build));
  writeFileSync(nextPath, next.zip);
  chmodSync(nextPath, 0o644);
  await publish(next);
  assert.notEqual(statSync(latest).ino, opened);
  assert.match(await publish(next), /已发布/u);
  await assert.rejects(publish(first), /新版本必须高于当前版本/u);
  await assert.rejects(publish(release(next.build, '替换')), /新版本必须高于当前版本/u);
  assert.deepEqual(readFileSync(latest), next.bytes);
  assert.deepEqual(readFileSync(join(hidden, 'previous.json')), first.bytes);
  assert.deepEqual(readFileSync(join(folder, archive(first.build))), first.zip);
  assert.deepEqual(readFileSync(nextPath), next.zip);
  assert.equal(statSync(join(folder, '../..')).mode & 0o777, 0o750);
  assert.equal(statSync(hidden).mode & 0o777, 0o700);
  assert.equal(statSync(join(hidden, 'previous.json')).mode & 0o777, 0o600);
  assert.equal(statSync(latest).mode & 0o777, 0o644);
  assert.equal(statSync(join(folder, archive(first.build))).mode & 0o777, 0o644);
});

test('2.1 至 2.7 独立发布并分别保留前版，拒绝跨渠道清单和同渠道降级', async t => {
  const {folder, hidden, release, publish} = setup(t);
  const old = release('2.1.32', '旧版');
  const bridge = release('2.1.33', '升级过渡版');
  const trial = release('2.2.0', '初版');
  const next = release('2.2.1', '新版');
  const transition = release('2.2.2', '过渡版');
  const current = release('2.3.0', '正式版');
  const patch = release('2.3.1', '过渡版');
  const stable = release('2.4.0', '正式版');
  const revision = release('2.4.1', '过渡版');
  const release25 = release('2.5.0', '正式版');
  const patch25 = release('2.5.1', '过渡版');
  const release26 = release('2.6.0', '正式版');
  const patch26 = release('2.6.1', '修订版');
  const bridge26 = release('2.6.2', '过渡版');
  const release27 = release('2.7.0', '正式版');
  const patch27 = release('2.7.1', '修订版');
  const oldFile = join(folder, 'latest.json'), newFile = join(folder, 'latest-2.2.json');
  const currentFile = join(folder, 'latest-2.3.json');
  const stableFile = join(folder, 'latest-2.4.json');
  const file25 = join(folder, 'latest-2.5.json');
  const file26 = join(folder, 'latest-2.6.json');
  const file27 = join(folder, 'latest-2.7.json');
  await publish(old);
  await publish(trial);
  await publish(next);
  assert.deepEqual(readFileSync(oldFile), old.bytes);
  assert.deepEqual(readFileSync(newFile), next.bytes);
  await publish(bridge);
  await publish(current);
  assert.deepEqual(readFileSync(newFile), next.bytes);
  await publish(transition);
  await publish(stable);
  assert.deepEqual(readFileSync(currentFile), current.bytes);
  await publish(patch);
  await publish(release25);
  assert.deepEqual(readFileSync(stableFile), stable.bytes);
  await publish(revision);
  await publish(release26);
  assert.deepEqual(readFileSync(file25), release25.bytes);
  await publish(patch25);
  assert.deepEqual(readFileSync(file26), release26.bytes);
  await publish(patch26);
  await publish(release27);
  assert.deepEqual(readFileSync(file26), patch26.bytes);
  assert.deepEqual(readFileSync(join(hidden, 'previous-2.6.json')), release26.bytes);
  await publish(bridge26);
  assert.deepEqual(readFileSync(file27), release27.bytes);
  await publish(patch27);
  await assert.rejects(publish(old), /新版本必须高于当前版本/u);
  await assert.rejects(publish(trial), /新版本必须高于当前版本/u);
  await assert.rejects(publish(next), /新版本必须高于当前版本/u);
  await assert.rejects(publish(current), /新版本必须高于当前版本/u);
  await assert.rejects(publish(stable), /新版本必须高于当前版本/u);
  await assert.rejects(publish(release25), /新版本必须高于当前版本/u);
  await assert.rejects(publish(release26), /新版本必须高于当前版本/u);
  await assert.rejects(publish(patch26), /新版本必须高于当前版本/u);
  await assert.rejects(publish(release27), /新版本必须高于当前版本/u);
  assert.throws(() => release('2.7.2', '错标', 'orgbravo-2.6-macOS-arm64'), /签名验证失败/u);
  assert.throws(() => release('2.6.2', '错标', 'orgbravo-2.5-macOS-arm64'), /签名验证失败/u);
  assert.throws(() => release('2.5.2', '错标', 'orgbravo-2.4-macOS-arm64'), /签名验证失败/u);
  assert.throws(() => release('2.4.2', '错标', 'orgbravo-2.3-macOS-arm64'), /签名验证失败/u);
  assert.throws(() => release('2.3.2', '错标', 'orgbravo-2.2-macOS-arm64'), /签名验证失败/u);
  assert.throws(() => release('2.2.2', '错标', 'orgbravo-2.1-macOS-arm64'), /签名验证失败/u);
  const wrong = Buffer.from(next.bytes.toString().replace('orgbravo-2.2-', 'orgbravo-2.1-'));
  await assert.rejects(publish({length: wrong.length, sha256: digest(wrong), input: Buffer.concat([wrong, next.zip])}),
    /清单目标、版本或大小无效/u);
  for (const [file, backup, latest, previous] of [
    [oldFile, 'previous.json', bridge, old], [newFile, 'previous-2.2.json', transition, next],
    [currentFile, 'previous-2.3.json', patch, current],
    [stableFile, 'previous-2.4.json', revision, stable],
    [file25, 'previous-2.5.json', patch25, release25],
    [file26, 'previous-2.6.json', bridge26, patch26],
    [file27, 'previous-2.7.json', patch27, release27],
  ]) {
    assert.deepEqual(readFileSync(file), latest.bytes);
    assert.deepEqual(readFileSync(join(hidden, backup)), previous.bytes);
    assert.equal(statSync(join(hidden, backup)).mode & 0o777, 0o600);
    assert.equal(statSync(file).mode & 0o777, 0o644);
    for (const item of [latest, previous]) assert.deepEqual(readFileSync(join(folder, archive(item.build))), item.zip);
  }
});

test('同版本并发提交只允许一个清单生效，重试不改写当前清单', async t => {
  const {folder, hidden, release, publish} = setup(t);
  const first = release('2.1.16', '起始');
  await publish(first);
  const competitors = ['甲', '乙', '丙'].map(notes => release('2.1.17', notes));
  const results = await Promise.allSettled(competitors.map(publish));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  for (const item of results) if (item.status === 'rejected') assert.match(item.reason.message, /新版本必须高于当前版本/u);
  const winner = competitors[results.findIndex(item => item.status === 'fulfilled')];
  const latest = join(folder, 'latest.json');
  const inode = statSync(latest).ino;
  await publish(winner);
  assert.equal(statSync(latest).ino, inode);
  assert.deepEqual(readFileSync(latest), winner.bytes);
  assert.deepEqual(readFileSync(join(hidden, 'previous.json')), first.bytes);
});
