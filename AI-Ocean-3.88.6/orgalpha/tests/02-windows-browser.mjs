import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {adaptBrowser} from '../deploy/orgalpha-v2/windows/browser-compat.mjs';
import {app, load, root} from './02-windows-fixture.mjs';

test('Windows 桌面包在未安装浏览器工具时可正常加载，企业甲工作区支持独占和释放', async t => {
  await assert.rejects(adaptBrowser(app), /与源文件不匹配/u);
  const {browserExecutable} = await load('src/orgalpha/client-workspace.mjs');
  const {createDesktopBrowser} = await load('src/orgalpha/desktop-browser.mjs');
  const {prepareWorkspaceDirectory} = await load('support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs');
  const {acquireSqliteOwner} = await load('src/dashboard/dashboard-owner.mjs');
  const {privateDirectory} = await load('src/runtime/private-db.mjs');
  const home = root;
  const keys = ['CODEX_HOME', 'PATH', 'AI_OCEAN_STANDALONE', 'HOME', 'USERPROFILE'];
  const previous = keys.map(key => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.CODEX_HOME = join(home, '共用目录');
  process.env.PATH = home;
  delete process.env.AI_OCEAN_STANDALONE;
  assert.equal(await browserExecutable(new AbortController().signal), false);
  await assert.rejects(browserExecutable(AbortSignal.abort()), {name: 'AbortError'});
  const browser = createDesktopBrowser({now: Date.now, profileId: null});
  await browser.close();
  const dir = await prepareWorkspaceDirectory();
  assert.equal(dir, join(home, '.local/share/ai-ocean-public/orgalpha/2.0/orgalpha-client/orgalpha-browser/ego-spaces'));
  assert.equal(existsSync(process.env.CODEX_HOME), false);
  assert.equal(privateDirectory(dir), true);
  const lock = join(dir, 'orgalpha-inspection.lock');
  const release = acquireSqliteOwner(lock, '工作区锁无效');
  try {
    assert.throws(() => acquireSqliteOwner(lock, '工作区锁无效'), {errcode: 5});
  } finally { release(); }
  acquireSqliteOwner(lock, '工作区锁无效')();
});
