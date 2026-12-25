import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {startBrowser} from '../src/standalone/browser.mjs';
import {withRoomBrowser} from '../src/simple/room-browser-space.mjs';
import {clickWhenReady, runBrowserModule, runBrowserProgram} from '../src/dashboard/platform.mjs';
import {clickPermit} from '../src/dashboard/platform-page.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

function isolated(t) {
  const original = process.env;
  const root = mkdtempSync(join(tmpdir(),'ao-local-'));
  process.env = {...original,AI_OCEAN_STANDALONE:'1',AI_OCEAN_BROWSER_OFFLINE:'1',
    CODEX_HOME:join(root,'data'),HOME:root,PATH:root};
  t.after(() => { process.env = original; rmSync(root,{recursive:true,force:true,maxRetries:4}); });
  return root;
}

test('独立版无需 Python，账户与同名空间跨进程互斥，释放后可重新取得',async t => {
  isolated(t);
  const id='10001', lease=await openAccountSpace(id);
  t.after(() => lease.release());
  const name=await lease.reserveName('测试');
  try {
    await assert.rejects(openAccountSpace(id),{code:'EGO_ACCOUNT_BUSY'});
    assert.equal(await lease.reserveName('测试'),null);
    const module=new URL('../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs',import.meta.url);
    const probe=`
      import {openAccountSpace} from ${JSON.stringify(module.href)};
      import {strictEqual} from 'node:assert';
      strictEqual(process.env.CODEX_HOME, process.argv[1]);
      strictEqual(process.env.AI_OCEAN_STANDALONE, '1');
      try { await (await openAccountSpace('10001')).release(); console.log('ok'); }
      catch (error) { console.log(error.code); }
    `;
    const check=async () => (await promisify(execFile)(process.execPath,
      ['--input-type=module','-e',probe,process.env.CODEX_HOME], {env:{...process.env}})).stdout.trim();
    assert.equal(await check(),'EGO_ACCOUNT_BUSY');
    await lease.release();
    assert.equal(await check(),'ok');
  } finally { await name.release(); }
});

test('独立版点击许可拒绝冒用管道，只有持有本次凭证的就绪消息可提交',async t => {
  isolated(t);
  const before={observed:true}, commits=[];
  const result=await clickWhenReady(async (_, {socketPath}) => {
    await assert.rejects(clickPermit({...socketPath,secret:'0'.repeat(64)},before));
    assert.equal(commits.length,0);
    return clickPermit(socketPath,before);
  },{},async (issue,signal,ready) => { commits.push(ready); issue(123456,100); },{},{operation:'managedCommit'});
  assert.deepEqual(commits,[before]);
  assert.deepEqual(result,{expiresAt:123456,validForMs:100});
  assert.equal(await clickWhenReady(async (_, {socketPath}) => clickPermit(socketPath),{},async () => {},{}),null);
});

test('独立版离线 Chrome 使用本机 Node 和 stdin，登录页隔离，独立工作区可读写和回收',
  {skip:!process.env.AI_OCEAN_BROWSER_PLAYWRIGHT && '设置 AI_OCEAN_BROWSER_PLAYWRIGHT 指向 playwright-core 后运行'},async t => {
    const directory=join(isolated(t),'浏览器');
    const browser=await startBrowser({directory});
    const prepare=() => withRoomBrowser({anchorId:'offline',anchor:'离线',company:'orgbravo',accountId:'10001'},binding =>
      runBrowserModule(new URL('../src/simple/room-browser-space.mjs',import.meta.url).href,'openRoomBrowser',
        [binding,{prepareOnly:true}],undefined,{label:'双页',timeout:20_000,maxBuffer:65536}));
    let first;
    const run=source => runBrowserProgram('const value=await (async()=>{'+source+'})();console.log("OE_RESULT "+JSON.stringify({ok:true,value}))',
      undefined,{label:'离线测试',timeout:15_000,maxBuffer:8192});
    try {
      assert.deepEqual(await run('return listTaskSpaces()'),[]);
      const id=await run(`const task=await taskSpace("离线空间");
        const page=task.page("p1");
        await page.goto("data:text/html,<button onclick='document.title=42'>test</button>");
        await page.click("button");
        return task.spaceId;`+' '.repeat(160000));
      assert.deepEqual(await run(`const task=await taskSpace(${id}); const title=await task.page("p1").title();
        const tabs=await task.tabs(); await task.finish({keep:[]}); return [tabs.length,title,await listTaskSpaces()]`),[1,'42',[]]);
      const pageModule=new URL('../src/dashboard/platform-page.mjs',import.meta.url).href;
      const grant=await clickWhenReady(async (_, {socketPath}) =>
        run('const {clickPermit}=await import('+JSON.stringify(pageModule)+');return clickPermit('+JSON.stringify(socketPath)+')'),
        {},async issue => issue(123456,100),{});
      assert.deepEqual(grant,{expiresAt:123456,validForMs:100});
      first=await prepare();
      assert.notEqual(first.pageTargets.smart,first.pageTargets.legacy);
    } finally { await browser.close(); }
    assert.throws(() => run('return listTaskSpaces()'),/未启动/u);
    const next=await startBrowser({directory});
    try {
      assert.deepEqual(await run('return listTaskSpaces()'),[]);
      assert.notEqual((await prepare()).spaceId,first.spaceId);
    }
    finally { await next.close(); }
  });
