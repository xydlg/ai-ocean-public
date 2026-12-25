import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {desktopFiles, readSources, writeRelease} from '../../../scripts/orgbravo-release-files.mjs';
import {adaptBrowser} from './browser-compat.mjs';

test('Windows 桌面包在未安装浏览器工具时可正常加载，工作区支持独占和释放', async t => {
  const temp = await mkdtemp(join(tmpdir(), '企业乙 核对-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const root = join(temp, 'Desktop');
  const files = await desktopFiles(await readSources([]));
  const storage = 'src/personal/storage.mjs';
  files.push([storage, await readFile(new URL('../../../' + storage, import.meta.url))]);
  await writeRelease(root, files);
  await adaptBrowser(root);
  await assert.rejects(adaptBrowser(root), /与源文件不匹配/u);

  const load = name => import(pathToFileURL(join(root, name)));
  const {browserExecutable} = await load('src/orgbravo/client-workspace.mjs');
  const {createDesktopBrowser} = await load('src/orgbravo/desktop-browser.mjs');
  const {prepareWorkspaceDirectory} = await load('support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs');
  const {acquireSqliteOwner} = await load('src/dashboard/dashboard-owner.mjs');
  const {privateDirectory} = await load('src/runtime/private-db.mjs');
  const home = join(temp, '本机 工作区');
  const keys = ['CODEX_HOME', 'PATH', 'AI_OCEAN_STANDALONE'];
  const previous = keys.map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.CODEX_HOME = home;
  process.env.PATH = temp;
  delete process.env.AI_OCEAN_STANDALONE;
  assert.equal(await browserExecutable(new AbortController().signal), false);
  await assert.rejects(browserExecutable(AbortSignal.abort()), {name: 'AbortError'});
  const browser = createDesktopBrowser({now: Date.now, profileId: null});
  await browser.close();
  const dir = await prepareWorkspaceDirectory();
  assert.equal(dir, join(home, 'oceanengine-ad-monitor-public', 'ego-spaces'));
  assert.equal(privateDirectory(dir), true);
  const lock = join(dir, 'orgbravo-inspection.lock');
  const release = acquireSqliteOwner(lock, '工作区锁无效');
  try {
    assert.throws(() => acquireSqliteOwner(lock, '工作区锁无效'), {errcode: 5});
  } finally { release(); }
  acquireSqliteOwner(lock, '工作区锁无效')();
});
