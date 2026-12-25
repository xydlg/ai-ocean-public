import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {releaseBuild, releaseVersion} from '../src/orgalpha/version.mjs';

const run = promisify(execFile);
const windows = resolve(import.meta.dirname, '../deploy/orgalpha-v2/windows');

test(`Windows ${releaseBuild} 使用独立的企业甲桌面包、启动器、资源和本地目录`, async t => {
  const work = await mkdtemp(join(import.meta.dirname, '28-updates-win-'));
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  resources.defer(() => rm(work, {recursive: true, force: true}));
  const env = {HOME: work, TMPDIR: work, CODEX_HOME: work, CFFIXED_USER_HOME: work,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'};
  const script = `
from pathlib import Path
import build, os, sys
work, node = map(Path, sys.argv[1:3])
version = sys.argv[3]
assert build.VERSION == version
assert build.ARCHIVE == f'Orgalpha-{version}-Windows-x64.zip'
assert build.TITLE == f'企业甲投放工作台 {version}'
assert 'var title = "企业甲投放工作台 " + version' in (build.HERE / 'launcher_windows.go').read_text()
data = build.windows_resources((build.HERE / 'orgalpha.ico').read_bytes(), build.NAME, build.VERSION)
assert build.VERSION.encode('utf-16-le') in data
assert build.NAME.encode('utf-16-le') in data
assert '企业乙'.encode('utf-16-le') not in data
app = work / build.TITLE / 'app'
app.mkdir(parents=True)
build.desktop(app, None, None, node, os.environ)
build.verify(app, node, os.environ)
for item in ['企业乙', 'orgbravo', 'token="0000000000"']:
    try:
        build.windows_text('src/orgalpha/test.mjs', item.encode())
    except ValueError:
        continue
    raise AssertionError(item)
`;
  await run('/usr/bin/python3', ['-B', '-c', script, work, process.execPath, releaseBuild], {env, cwd: windows});
  const app = join(work, `企业甲投放工作台 ${releaseBuild}/app`);
  const files = await readdir(join(app, 'scripts'));
  assert.ok(files.includes('orgalpha-windows.mjs'));
  assert.ok(files.every(name => !/(?:orgalpha-(?:mac-|online|upgrade|sign-|update-)|orgbravo)/iu.test(name)));
  const modules = await readdir(join(app, 'src/orgalpha'));
  for (const name of ['expert-reference', 'expert-scope', 'expert-use', 'expert-audit', 'expert-call', 'learning-session-cache']) {
    assert.ok(modules.includes(name + '.mjs'), name);
  }
  assert.equal(modules.includes('expert-catalog.mjs'), false);
  const {stdout} = await run(process.execPath, ['scripts/orgalpha-windows.mjs', '--version'], {cwd: app, env});
  const {company, build, protocol, port} = JSON.parse(stdout);
  assert.deepEqual({company, build, protocol, port}, {company: 'orgalpha', build: releaseBuild, protocol: '2.0', port: 4329});
  const html = await readFile(join(app, 'src/orgalpha/web/index.html'), 'utf8');
  assert.ok(html.includes(`<title>企业甲 ${releaseVersion} 投放工作台 · Windows</title>`));
  assert.match(await readFile(join(app, 'src/orgalpha/client.mjs'), 'utf8'), /在 Windows 上导入/u);
  const token = randomBytes(32).toString('base64url');
  const accountIds = demoAccounts.map(row => row.accountId);
  const sources = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
  resources.defer(sources.close);
  const center = await startCenter({host: '127.0.0.1', port: 0, directory: join(work, 'center'), intervalMs: 3_600_000,
    devices: [{id: 'win-test', accountIds, tokenHash: createHash('sha256').update(token).digest('hex')}],
    collectionAccountIds: accountIds, ocean: sources.ocean, anchorLabels: demoAnchorLabels, adScope: 'account'});
  resources.defer(center.close);
  const config = join(work, '.local/share/ai-ocean-public/orgalpha/2.0');
  await mkdir(config, {mode: 0o700, recursive: true});
  await writeFile(join(config, 'client.json'), JSON.stringify({centerUrl: center.url, token}), {flag: 'wx', mode: 0o600});
  const messages = [{id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: {name: 'orgalpha-windows-test', version: '1'}}}, {method: 'notifications/initialized'},
    {id: 2, method: 'tools/list', params: {}}];
  const input = messages.map(row => JSON.stringify({jsonrpc: '2.0', ...row}) + '\n').join('');
  const mcp = run(process.execPath, ['scripts/orgalpha-mcp.mjs'], {env, cwd: app, timeout: 10000});
  mcp.child.stdin.end(input);
  const [welcome, list] = (await mcp).stdout.trim().split('\n').map(line => JSON.parse(line).result);
  assert.deepEqual(welcome.serverInfo, {name: company, version: build});
  assert.equal(list.tools.length, 17);
  assert.ok(list.tools.every(row => row.name.startsWith('orgalpha_')));
  for (const name of ['orgalpha_list_session_reviews', 'orgalpha_list_experience_patterns', 'orgalpha_list_operator_lessons']) {
    const tool = list.tools.find(row => row.name === name);
    assert.equal(tool?.annotations.readOnlyHint, true, name);
    assert.equal(tool?.annotations.destructiveHint, false, name);
  }
  const views = list.tools.find(row => row.name === 'orgalpha_list_operator_lessons').inputSchema.properties.view;
  assert.deepEqual(views.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  assert.equal(views.default, 'lessons');
});
