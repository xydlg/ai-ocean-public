import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {runBrowserProgram} from '../src/dashboard/platform.mjs';

// The existing macOS source sandbox intentionally omits Ubuntu deployment
// files. A missing adapter in a normal checkout is always a test failure.
const runtime = new URL('../deploy/ubuntu-center/browser/test-runtime.mjs', import.meta.url);
const excluded = Boolean(process.env.OCEANENGINE_TEST_PROJECT_DIR && !existsSync(runtime)) && 'Mac 沙箱未打包 Ubuntu 部署文件';
const {hasTestBrowser, startTestBrowser} = excluded ? {} : await import(runtime);
const noBrowser = excluded || (!hasTestBrowser && '请设置 AI_OCEAN_BROWSER_PLAYWRIGHT 运行真实 Chromium 离线测试');

test('Linux 适配器只分派允许的页面原语，脚本与参数不在服务进程中执行', {skip:excluded}, async () => {
  const {operate} = await import('../deploy/ubuntu-center/browser/page.mjs');
  const page = {evaluate: value => value};
  const expression = await operate(page, 'evaluate', [{source:'arg => arg', isFunction:true, hasArgument:true},
    '");throw Error("argument escaped")//']);
  assert.match(expression, /JSON\.parse/u);
  await assert.rejects(operate(page, 'constructor', []), /不支持/u);
  await assert.rejects(operate(page, 'mouse.constructor', []), /不支持/u);
  await assert.rejects(operate(page, 'goto', ['file:///']), /只允许/u);
  await assert.rejects(operate(page, 'goto', ['javascript:void(0)']), /只允许/u);
});

test('Linux 专用目录拒绝宽权限、链接路径与多配置，进程独占持久目录', {skip:excluded}, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'ao-private-'));
  const prev = process.env;
  const home = join(temp, 'private');
  process.env = {...prev, AI_OCEAN_BROWSER_OFFLINE:'1', AI_OCEAN_BROWSER_DIR:home, AI_OCEAN_BROWSER_PROFILE_ID:'local'};
  t.after(() => { process.env = prev; rmSync(temp, {recursive:true, force:true}); });
  const {reserveProfile} = await import('../deploy/ubuntu-center/browser/workspaces.mjs');
  symlinkSync(temp, home);
  assert.throws(reserveProfile, /独占|仅当前用户/u);
  rmSync(home);
  const state = reserveProfile();
  assert.equal(state.profileId, 'local');
  state.db.close();
  chmodSync(home, 0o755);
  assert.throws(reserveProfile, /仅当前用户/u);
  chmodSync(home, 0o700);
  process.env.AI_OCEAN_BROWSER_PROFILE_ID = 'different';
  assert.throws(reserveProfile, {code:'EGO_ROOM_PROFILE_MISMATCH'});
  process.env.AI_OCEAN_BROWSER_PROFILE_ID = 'local';
  rmSync(join(home, 'chromium', '.ai-ocean-profile'));
  assert.throws(reserveProfile, {code:'EGO_ROOM_PROFILE_MISMATCH'});
});

test('真实 Chromium 兼容 -e、stdin、导航、严格定位、键鼠与标准版等待回执', {skip:noBrowser}, async t => {
  const {dir, run, manage} = await startTestBrowser(t);
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(dir, 'worker.sock')).mode & 0o777, 0o600);
  await assert.rejects(manage('serve'), /其他进程/u);
  await assert.rejects(manage('list-lost'), /其他进程/u);
  process.env.AI_OCEAN_BROWSER_PROFILE_ID = 'other';
  try { await assert.rejects(run('throw new Error("wrong worker started")'), /模式或配置/u); }
  finally { process.env.AI_OCEAN_BROWSER_PROFILE_ID = 'offline-chromium'; }
  const create = `const task = await taskSpace("合成页", {profileId:"offline-chromium"});
    console.log("OE_RESULT " + JSON.stringify({ok:true,value:task.spaceId}));`;
  const id = await runBrowserProgram(create, undefined, {label:'合成任务', timeout:12_000, maxBuffer:1024});
  const html = '<meta charset="UTF-8"><title>离线</title><input id="i"><button>自定义列</button>' +
    '<script>window.hits=[];document.querySelector("button").onclick=e=>hits.push(e.isTrusted)</script>';
  const source = `
    const task = await taskSpace(${id});
    const page = task.page('p1');
    await page.goto(${JSON.stringify('data:text/html,' + encodeURIComponent(html))});
    await page.reload({timeout:5000});
    await page.fill('#i','hello');
    await page.press('#i','End');
    await page.keyboard.insertText('离线');
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.hover('button:text-is("自定义列")',{label:'模拟悬停'});
    await page.click('loc=role:button[name="自定义列"]',{label:'模拟点击'});
    await page.click('xpath=//button');
    const [x,y] = await page.evaluate(() => {
      const rect = document.querySelector("button").getBoundingClientRect();
      return [rect.x+rect.width/2, rect.y+rect.height/2];
    });
    await page.mouse.move(x,y,{label:'移动指针'});
    await page.mouse.click(x,y,{label:'测试原生点击'});
    const ready = await page.waitForFunction(n => hits.length === n, 3, {timeout:1000});
    const timed = await page.waitForFunction(() => false, undefined, {timeout:50}).catch(e => e.message);
    const body = await page.evaluate(value => [typeof process,document.querySelector('#i').value,hits,value],
      {payload:'字面量 " ' + String.fromCharCode(10)});
    console.log(JSON.stringify([ready, timed, await page.title(), body]));
  `;
  assert.deepEqual(JSON.parse(await run(source)), [true,'page.waitForFunction timed out after 50ms','离线',
    ['undefined','hello离线!',[true,true,true],{payload:'字面量 " \n'}]]);
  const deny = JSON.parse(await run(`
    const check = fn => fn().catch(e => e.code);
    const task = await taskSpace(${id});
    const errors = await Promise.all([
      check(() => taskSpace("合成页")), check(() => taskSpace("其他", {profileId:"another"})),
      check(() => claimTaskSpace(${id})), check(() => takeOverTaskSpace(${id})),
      check(() => task.finish({keep:['p1']})),
    ]);
    console.log(JSON.stringify([errors,await task.page('p1').evaluate('hits.length')]));
    await task.finish({keep:[]});`, {stdin:false}));
  assert.deepEqual(deny, [['EGO_SPACE_NAME_CONFLICT','EGO_ROOM_PROFILE_MISMATCH','EGO_UNSUPPORTED','EGO_UNSUPPORTED','EGO_SPACE_PROTECTED'],3]);
});

test('同名并发仅创建一次，断连和超时锁定原空间，不影响其他空间，重启不重发', {skip:noBrowser}, async t => {
  const {run, worker, stop, start, manage} = await startTestBrowser(t, {timeout:3000});
  const open = `console.log(await taskSpace("并发").then(t => t.spaceId, e => e.code))`;
  const pair = (await Promise.all([run(open), run(open)])).map(s => s.trim());
  assert.equal(pair.filter(value => value === 'EGO_SPACE_NAME_CONFLICT').length, 1);
  const id = Number(pair.find(value => Number.isSafeInteger(Number(value))));
  assert.ok(id > 0);
  const other = Number(await run('console.log((await taskSpace("正常")).spaceId)'));
  const hanging = worker(`
    const page = (await taskSpace(${id})).page('p1');
    const slow = page.evaluate(() => new Promise(() => {}));
    const status = await page.evaluate(() => 42).catch(e => e.code);
    console.log(status);
    await slow;
  `);
  const killed = assert.rejects(hanging, error => error.signal === 'SIGKILL');
  const [out] = await once(hanging.child.stdout, 'data');
  assert.equal(out.toString().trim(), 'EGO_SPACE_BUSY');
  hanging.child.kill('SIGKILL');
  await killed;
  const directory = async () => JSON.parse(await run('console.log(JSON.stringify(await listTaskSpaces()))'));
  for (let i=0; i<10 && !(await directory()).find(space => space.id === id)?.pinned; i++) await delay(50);
  assert.equal((await directory()).find(space => space.id === id).ownership, 'unknown');
  assert.equal(await run(`const task=await taskSpace(${other}); console.log(await task.page('p1').evaluate(() => 123));`), '123\n');
  const timedClick = await run(`
    const task = await taskSpace("控件超时");
    console.log(await task.page('p1').click('#missing',{timeout:60}).catch(e => e.code));
  `);
  assert.equal(timedClick.trim(), 'EGO_OPERATION_UNCERTAIN');
  assert.equal((await directory()).find(space => space.name === '控件超时').pinned, true);
  const result = await run(`
    const task = await taskSpace("超时");
    const page = task.page('p1');
    console.log(await page.evaluate(() => new Promise(() => {})).catch(e => e.code));`);
  assert.equal(result.trim(), 'EGO_OPERATION_UNCERTAIN');
  assert.equal((await directory()).find(space => space.name === '超时').pinned, true);
  await stop();
  assert.equal(JSON.parse((await manage('list-lost')).stdout).length, 4);
  await manage('acknowledge-lost', String(id));
  await assert.rejects(manage('acknowledge-lost', String(id)), /未找到/u);
  await start();
  const next = Number(await run(open));
  assert.ok(next > id);
  assert.equal((await directory()).find(space => space.id === other).ownership, 'unknown');
});
