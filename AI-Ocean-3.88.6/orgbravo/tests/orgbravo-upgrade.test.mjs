import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {specification} from '../scripts/orgbravo-mac-build.mjs';
import {desktopFiles, readSources, writeRelease} from '../scripts/orgbravo-release-files.mjs';
import {buildOrder, developerRequirement, verifyNodeHash} from '../scripts/orgbravo-upgrade.mjs';
import {inspectClient} from '../src/orgbravo/client-config.mjs';
import {releaseBuild, releaseVersion} from '../src/orgbravo/version.mjs';

test('旧版可回退到原 Node.js 运行时，2.1.12 起只接受指定的 24.24.0 摘要', () => {
  const previous = '27db838bb204ef7c21df2931f5656e4c8fb32e6e947f363a402b49714d32b5b1';
  const current = '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37';
  for (const build of ['2.0.0', '2.0.2', '2.1.0', '2.1.10', '2.1.11']) {
    verifyNodeHash(build, previous);
    verifyNodeHash(build, current);
    assert.throws(() => verifyNodeHash(build, '0'.repeat(64)), /签名/u);
  }
  for (const build of ['2.1.12', '2.1.13', '2.1.14', '2.1.15', '2.1.100', '2.5.0', '2.5.1', '2.6.0', '2.6.1', '2.6.2',
    '2.6.9999', '2.7.0', '2.7.9999', '3.80.0', '3.80.9999', '3.81.0', '3.81.9999', '3.82.0', '3.82.1', '3.82.9', '3.82.10', '3.82.9999', '3.83.0', '3.83.1', '3.83.9', '3.83.10', '3.83.9999',
    '3.84.0', '3.84.1', '3.84.9', '3.84.10', '3.84.9999', '3.85.0', '3.85.1', '3.85.9', '3.85.10', '3.85.9999',
    '3.86.0', '3.86.1', '3.86.9', '3.86.10', '3.86.9999',
    '3.87.0', '3.87.1', '3.87.9', '3.87.10', '3.87.9999',
    '3.88.0', '3.88.1', '3.88.9', '3.88.10', '3.88.9999']) {
    verifyNodeHash(build, current);
    assert.throws(() => verifyNodeHash(build, previous), /签名/u);
    assert.throws(() => verifyNodeHash(build, '0'.repeat(64)), /签名/u);
  }
  assert.throws(() => verifyNodeHash('2.1.011', previous), /兼容/u);
});

test('3.87 升至 3.88 时，构建脚本、升级排序和客户端读取的版本一致，保留 2.0 协议', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'td-version-')));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const contents = join(directory, 'Contents');
  const desktop = join(contents, 'Resources/Desktop');
  mkdirSync(join(contents, 'Resources'), {recursive: true});
  const config = 'src/orgbravo/client-config.mjs';
  const files = await desktopFiles(await readSources([]));
  await writeRelease(desktop, files.filter(([file]) => file.endsWith('.mjs')));
  const read = (plist, build) => {
    writeFileSync(join(contents, 'Info.plist'), plist);
    return import(pathToFileURL(join(desktop, config)).href + '?' + build);
  };
  const args = ['--out', join(directory, 'release')];
  const current = specification(args);
  assert.equal(releaseVersion, '3.88');
  assert.equal(releaseBuild, '3.88.6');
  assert.equal(current.plist, specification([...args, '--version', releaseBuild]).plist);
  for (const build of ['3.80.0', '3.81.0', '3.82.0', '3.83.1', '3.84.1', '3.85.1', '3.86.0', '3.87.0', '3.88.6']) {
    const version = build.slice(0, build.lastIndexOf('.'));
    assert.equal(specification([...args, '--version', version]).plist, specification([...args, '--version', build]).plist);
  }
  let previous = buildOrder('3.5.9999');
  for (const build of ['3.80.0', '3.80.9999', '3.81.0', '3.81.9', '3.81.10', '3.81.9999', '3.82.0', '3.82.1', '3.82.9', '3.82.10', '3.82.9999', '3.83.0', '3.83.1', '3.83.9', '3.83.10', '3.83.9999',
    '3.84.0', '3.84.1', '3.84.9', '3.84.10', '3.84.9999', '3.85.0', '3.85.1', '3.85.9', '3.85.10', '3.85.9999',
    '3.86.0', '3.86.1', '3.86.9', '3.86.10', '3.86.9999',
    '3.87.0', '3.87.1', '3.87.9', '3.87.10', '3.87.9999',
    '3.88.0', '3.88.1', '3.88.9', '3.88.10', '3.88.9999']) {
    const {plist, manual} = specification([...args, '--version', build]);
    assert.equal(manual, true);
    assert.ok(buildOrder(build) > previous);
    previous = buildOrder(build);
    const client = await read(plist, build);
    const display = build.slice(0, build.lastIndexOf('.'));
    assert.ok(plist.includes(`<key>CFBundleShortVersionString</key><string>${display}</string>`));
    assert.ok(plist.includes('<key>OrgbravoProtocol</key><string>2.0</string>'));
    assert.deepEqual([client.clientBuild, client.clientVersion, client.clientProtocol], [build, display, '2.0']);
  }
  for (const bad of ['3.8.0', '3.80.00', '3.80.10000', '3.81.00', '3.81.01', '3.81.10000', '3.81.1beta', '3.82.00', '3.82.01', '3.82.10000', '3.82.1beta', '3.83.00', '3.83.01', '3.83.10000', '3.83.1beta',
    '3.84.00', '3.84.01', '3.84.10000', '3.84.1beta', '3.85.00', '3.85.01', '3.85.10000', '3.85.1beta',
    '3.86.00', '3.86.01', '3.86.10000', '3.86.1beta',
    '3.87.00', '3.87.01', '3.87.10000', '3.87.1beta',
    '3.88.00', '3.88.01', '3.88.10000', '3.88.1beta', '3.89.0']) {
    assert.throws(() => buildOrder(bad), /兼容/u);
    assert.throws(() => specification([...args, '--version', bad]), /--version/u);
    await assert.rejects(read(current.plist.replace(releaseBuild, bad), bad), /无法识别企业乙客户端构建版本/u);
  }
  writeFileSync(join(contents, 'Info.plist'), specification([...args, '--version', '3.80.0']).plist);
  const {startClient} = await import(pathToFileURL(join(desktop, 'src/orgbravo/client.mjs')));
  const settings = {directory: join(directory, 'data'), centerUrl: 'http://127.0.0.1:1', token: randomUUID(), port: 0};
  const local = await startClient(settings);
  try {
    const running = {...settings, port: Number(new URL(local.url).port)};
    assert.deepEqual(await inspectClient(running), {build: '3.80.0', url: null});
    assert.equal(await inspectClient({...running, token: randomUUID()}), null);
  } finally { await local.close(); }
});

test('正式签名只离线校验参数，凭据缺失、团队不符、重复和非显式提交均提前拒绝', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'td-signing-')));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const builder = join(import.meta.dirname, '../scripts/orgbravo-mac-build.mjs');
  const identity = 'Developer ID Application: Synthetic Example (ABCD123456)';
  const profile = 'synthetic-credentials';
  const keychain = join(directory, 'absent');
  const options = ['--version', '2.1', '--team-id', 'ABCD123456', '--developer-id', identity,
    '--keychain', keychain, '--notary-profile', profile];
  function run(args, status) {
    const result = spawnSync(process.execPath, [builder, ...args], {cwd: directory, timeout: 5000, encoding: 'utf8',
      env: {HOME: directory, CFFIXED_USER_HOME: directory, TMPDIR: directory, CODEX_HOME: directory}});
    assert.equal(result.status, status);
    for (const hidden of [identity, profile, directory]) assert.ok(!(result.stdout + result.stderr).includes(hidden));
    assert.equal(status ? result.stdout : result.stderr, '');
    assert.deepEqual(readdirSync(directory), []);
    return status ? result.stderr : result.stdout;
  }
  assert.match(run([...options, '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '2.6.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '2.7.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.80.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.81.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.82.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.83.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.83.1'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.84.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.84.1'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.85.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.85.1'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.86.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.87.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.with(1, '3.88.0'), '--check-signing'], 0), /格式检查通过/u);
  assert.match(run([...options.slice(2), '--check-signing'], 1), /正式发布参数不完整/u);
  const out = ['--out', join(directory, 'release')];
  assert.match(run([...options, ...out, '--notarize'], 1), /缺少指定的私有发布凭据/u);
  for (let i = 0; i < options.length; i += 2) run([...options.toSpliced(i, 2), ...out, '--notarize'], 1);
  for (const args of [
    [...options, ...out], [...options, '--check-signing', '--notarize', ...out],
    [...options, '--check-signing', '--team-id', 'ABCD123456'],
    [...options.with(3, 'ABCD123459'), '--check-signing'],
    [...options.with(5, 'Apple Development: Synthetic (ABCD123456)'), '--check-signing'],
    [...options.with(7, './absent'), '--check-signing'],
    [...options.with(9, 'test\n'), '--check-signing'],
    ...['2.0', '2.1.00', '2.1.1beta', '2.1.99999', '3.0'].map(version => ['--version', version, ...out]),
  ]) run(args, 1);
  assert.throws(() => developerRequirement('ABCD123456" or true'), /兼容/u);
  assert.match(developerRequirement('ABCD123456'), /anchor apple generic.*subject\.OU.*ABCD123456/u);
});
