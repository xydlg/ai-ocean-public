import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {serve} from '../src/dashboard/server.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const require=createRequire(import.meta.url);
let playwright;
try {playwright=require(process.env.PLAYWRIGHT_PATH || 'playwright');}
catch (error) {if (process.env.PLAYWRIGHT_PATH || error.code!=='MODULE_NOT_FOUND') throw error;}
const options={skip:!playwright && '设置 PLAYWRIGHT_PATH 可运行浏览器验收',timeout:25_000};
const files=new URL('../src/dashboard/web/',import.meta.url);
const origin='http://127.0.0.1:45193';
const reason='账户目录暂不可用，暂时隐藏未核实归属的旧历史。';
// The same local ID in both stores makes the owning path and its CSRF token observable.
const localId='desk-00000000-0000-4000-8000-000000000802';
const now=Date.UTC(2026,11,3);

function workspace(company,name,accountId) {
  const local={id:localId,anchor:name+'本地场次',accountId,goal:'测试交接',createdAt:now,
    sampleSource:'browser',timeZone:'Asia/Shanghai',intervalSec:60,mode:'observe',status:'running',projectIds:[]};
  const archive={...local,id:'legacy:'+company,anchor:name+'旧场次',historical:true,status:'stopped',createdAt:now-86_400_000};
  return {local,archive,online:true,csrf:company+'-initial',projectName:name+'旧项目明细'};
}

async function fixture(t) {
  const browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
  context.setDefaultTimeout(4_000);
  const spaces={orgbravo:workspace('orgbravo','企业乙','90101'),orgalpha:workspace('orgalpha','企业甲','90102')};
  const requests=[],writes=[],unexpected=[],errors=[];
  const pauses=new Map();
  function holdNext(owner,action) {
    const key=owner+'/'+action;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    pauses.set(key,()=>{
      pauses.delete(key);
      entered.resolve();
      return release.promise;
    });
    return {entered:entered.promise,release:release.resolve};
  }
  context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin===origin) {
      const format={'/app.js':'text/javascript','/api-reports.mjs':'text/javascript','/live-wall.mjs':'text/javascript',
        '/style.css':'text/css','/live-wall.css':'text/css'};
      if (req.method()==='GET') {
        if (/^\/(?:company\/(?:orgbravo|orgalpha)\/)?$/u.test(url.pathname))
          return route.fulfill({contentType:'text/html',body:await readFile(new URL('index.html',files))});
        if (Object.hasOwn(format,url.pathname))
          return route.fulfill({contentType:format[url.pathname],body:await readFile(new URL(url.pathname.slice(1),files))});
        if (url.pathname==='/favicon.ico') return route.fulfill({status:204,body:''});
      }
      const match=/^\/company\/(orgbravo|orgalpha)\/api\/(state|round|stop|live-plans)$/u.exec(url.pathname);
      if (match) {
        const [,owner,action]=match,s=spaces[owner],id=url.searchParams.get('sessionId');
        requests.push({owner,action,id});
        await pauses.get(owner+'/'+action)?.();
        if (req.method()==='GET' && action==='live-plans') return route.fulfill({json:{plans:[],nextBefore:null}});
        if (req.method()==='GET' && action==='state') {
          if (id===s.archive.id && !s.online) return route.fulfill({status:503,json:{error:reason}});
          const sessions=[s.local,s.online?s.archive:null].filter(Boolean);
          const session=id?sessions.find(item=>item.id===id):sessions[0];
          if (id && !session) return route.fulfill({status:404,json:{error:'场次不存在'}});
          return route.fulfill({json:{session:session??null,sessions,rounds:session?.historical?[{id:'first',at:now}]:[],
            actions:[],decisions:[],connection:{connected:false},settings:{},csrf:s.csrf,...(!s.online&&{historyUnavailable:reason})}});
        }
        if (req.method()==='GET' && action==='round' && id===s.archive.id && url.searchParams.get('id')==='first') {
          if (!s.online) return route.fulfill({status:503,json:{error:reason}});
          return route.fulfill({json:{id:'first',at:now,projects:[{id:'90001',name:s.projectName}]}});
        }
        if (req.method()==='POST' && action==='stop') {
          const token=req.headers()['x-csrf-token'],body=req.postDataJSON();
          writes.push({owner,action,token,body});
          if (token!==s.csrf) return route.fulfill({status:403,json:{error:'公司令牌已失效'}});
          if (body.sessionId===s.local.id && body.closeProjects===false) {
            s.local.status='stopped';
            return route.fulfill({json:{ok:true}});
          }
        }
      }
    }
    unexpected.push(req.method()+' '+url.pathname);
    return route.abort();
  });
  t.after(()=>{assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);});
  return {context,spaces,requests,writes,holdNext};
}

async function openActivityAndStop(page) {
  await page.getByRole('link',{name:'判断与操作',exact:true}).click();
  await page.getByRole('button',{name:'场次控制',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'结束监控',exact:true}).click();
  await dialog.getByRole('button',{name:'结束并交回人工',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await page.getByRole('heading',{level:1,name:'判断与操作'}).waitFor();
}

test('正常页面开场，目录 503 且旧库等待迁移，重开与刷新后能交接至 stopped',options,async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ocean-session-handoff-ui-'));
  let app,browser,online=true;
  t.after(async()=>{
    try {await browser?.close();} finally {
      try {await app?.close();} finally {await rm(directory,{recursive:true,force:true});}
    }
  });
  const forbidden=t.mock.fn(()=>{throw new Error('出现未经请求的平台操作、报表读取或模型调用');});
  const handoffs=[];
  const reportClients=Object.fromEntries(['orgbravo','orgalpha'].map((company,i)=>[company,{
    async listReportAccounts(){
      if (!online) throw Object.assign(new Error('测试目录 503'),{status:503});
      return {advertisers:[{advertiserId:String(90101+i),name:company}]};
    },
    readReportRange:forbidden,readReportDetails:forbidden,
  }]));
  const deps={directory,port:0,includeHistory:false,reportClients,
    ledger:{knowledge:()=>null,configure:async()=>{},record:forbidden,end:async(s,verified)=>{
      handoffs.push({id:s.id,accountId:s.accountId,verified});
      return {outcome:'handed_off'};
    }},
    platform:{capture:forbidden,setEnabled:forbidden,verifyStopped:forbidden},
    ai:{status:async()=>({connected:false}),analyze:forbidden,close(){}},
  };
  app=await serve({...deps,worker:false});
  browser=await playwright.chromium.launch({channel:'chrome',args:['--disable-background-networking']});
  const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
  const unexpected=[],errors=[];
  context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  await context.route('**/*',route=>{
    if (new URL(route.request().url()).origin===app.url) return route.continue();
    unexpected.push(route.request().url());
    return route.abort();
  });
  const first=await context.newPage();
  await first.goto(app.url+'/company/orgbravo/?source=browser#history');
  await first.getByRole('button',{name:'开始新场次'}).click();
  const dialog=first.getByRole('dialog');
  await dialog.getByLabel('主播名称').fill('新开的本地监控');
  await dialog.getByLabel('投放账户 ID').fill('90101');
  await dialog.getByLabel('经营目标',{exact:true}).fill('交回人工');
  await dialog.getByRole('button',{name:'开始监控'}).click();
  await first.locator('.heading p').filter({hasText:'新开的本地监控'}).waitFor();

  const bookmark=new URL(first.url()),sessionId=bookmark.searchParams.get('sessionId');
  assert.ok(sessionId?.startsWith('desk-'));
  await first.close();
  await app.close();

  // Reopen the assigned workspace while the independent pre-split store is still awaiting attribution.
  openDashboard(directory).close();
  online=false;
  app=await serve({...deps,worker:true});
  assert.equal((await fetch(app.url+'/api/reports/orgbravo/accounts')).status,503);
  const page=await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(app.url+bookmark.pathname+bookmark.search+bookmark.hash);
  await page.locator('.heading p').filter({hasText:'新开的本地监控'}).waitFor();
  await page.reload();
  await page.locator('.heading p').filter({hasText:'新开的本地监控'}).waitFor();
  await openActivityAndStop(page);
  await page.getByRole('link',{name:'场次历史',exact:true}).click();
  await page.getByRole('row').filter({hasText:'新开的本地监控'}).getByText('已交回人工',{exact:true}).waitFor();
  const final=await fetch(app.url+'/company/orgbravo/api/state?'+new URLSearchParams({sessionId}));
  assert.equal(final.status,200);
  assert.equal((await final.json()).session.status,'stopped');
  assert.deepEqual(handoffs,[{id:sessionId,accountId:'90101',verified:false}]);
  assert.equal(forbidden.mock.callCount(),0);
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
});

test('已选旧历史遇到 503 会隐藏其轮次明细，仍能停止本公司场次，目录恢复后可重新打开历史',options,async t=>{
  const {context,spaces,requests,writes}=await fixture(t);
  const page=await context.newPage(),s=spaces.orgbravo;
  const historyLink=page.getByRole('link',{name:'场次历史',exact:true});
  const projectsLink=page.getByRole('link',{name:'项目与素材',exact:true});
  const selectArchive=()=>page.getByRole('row').filter({hasText:s.archive.anchor}).getByRole('button',{name:'查看场次'}).click();
  const readRound=async()=>{
    await projectsLink.click();
    await page.getByLabel('采样轮次').selectOption('first');
    await page.getByRole('heading',{name:s.projectName,exact:true}).waitFor();
  };
  await page.goto(origin+'/#history');
  await selectArchive();
  await page.locator('.archive-status').waitFor();
  await readRound();
  const oldProject=s.projectName;
  const overviewRead=page.waitForResponse(r=>{
    const url=new URL(r.url());
    return url.pathname==='/company/orgbravo/api/state' && url.searchParams.get('sessionId')===s.archive.id;
  });
  await page.getByRole('link',{name:'投放总览',exact:true}).click();
  await overviewRead;
  const before=requests.length;
  s.online=false;
  s.csrf='orgbravo-restarted';
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('.heading p').filter({hasText:s.local.anchor}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/company/orgbravo/');
  assert.notEqual(new URL(page.url()).searchParams.get('sessionId'),s.archive.id);
  assert.equal(await page.locator('.archive-status').count(),0);
  const after=requests.slice(before).filter(r=>r.owner==='orgbravo' && r.action==='state');
  const failedSelection=after.findIndex(r=>r.id===s.archive.id);
  assert.ok(failedSelection>=0 && after.slice(failedSelection+1).some(r=>r.id===null));
  // No intervening page read can repair an obsolete token in the fallback snapshot.
  await openActivityAndStop(page);
  assert.deepEqual(writes,[{owner:'orgbravo',action:'stop',token:'orgbravo-restarted',body:{sessionId:localId,closeProjects:false}}]);
  assert.equal(spaces.orgalpha.local.status,'running');

  await projectsLink.click();
  await page.locator('.heading p').filter({hasText:s.local.anchor}).waitFor();
  assert.equal(await page.getByRole('heading',{name:oldProject,exact:true}).count(),0);
  await historyLink.click();
  await page.getByText(reason,{exact:false}).first().waitFor();
  assert.equal(await page.getByRole('row').filter({hasText:s.archive.anchor}).count(),0);
  assert.ok(await page.getByRole('row').filter({hasText:spaces.orgalpha.archive.anchor}).isVisible());
  s.online=true;
  s.projectName='重新验户后的项目明细';
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('row').filter({hasText:s.archive.anchor}).waitFor();
  assert.ok(!(await page.locator('main').innerText()).includes(reason));
  await selectArchive();
  await readRound();
  assert.equal(await page.getByRole('heading',{name:oldProject,exact:true}).count(),0);
});

test('未指定场次时自动展示的旧历史失去归属后会清除已选轮次和项目明细',options,async t=>{
  const {context,spaces,holdNext}=await fixture(t);
  const page=await context.newPage(),s=spaces.orgbravo;
  s.local=null;
  await page.goto(origin+'/company/orgbravo/#projects');
  await page.getByLabel('采样轮次').selectOption('first');
  await page.getByRole('heading',{name:s.projectName,exact:true}).waitFor();

  const sibling=holdNext('orgalpha','state');
  try {
    s.online=false;
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await sibling.entered;
    await page.locator('.archive-status').waitFor({state:'detached'});
    assert.equal(await page.getByLabel('采样轮次').count(),0);
    assert.equal(await page.getByRole('heading',{name:s.projectName,exact:true}).count(),0);
    assert.ok(!(await page.locator('#page').innerText()).includes(s.archive.anchor));
  } finally {sibling.release();}
  await page.getByRole('link',{name:'场次历史',exact:true}).click();
  await page.getByText(reason,{exact:false}).first().waitFor();
  assert.equal(await page.getByRole('row').filter({hasText:s.archive.anchor}).count(),0);
  assert.ok(await page.getByRole('row').filter({hasText:spaces.orgalpha.archive.anchor}).isVisible());
});

test('轮次读取途中刷新并替换下拉框，仍显示同公司同场次所选轮次',options,async t=>{
  const {context,spaces,holdNext}=await fixture(t);
  const page=await context.newPage(),s=spaces.orgbravo;
  const query=new URLSearchParams({sessionId:s.archive.id});
  await page.goto(origin+'/company/orgbravo/?'+query+'#projects');
  const picker=page.getByLabel('采样轮次');
  await picker.waitFor();
  const round=holdNext('orgbravo','round');
  try {
    await picker.selectOption('first');
    await round.entered;
    const original=await picker.elementHandle();
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(previous=>document.querySelector('#round-choice')!==previous,original);
    assert.equal(await picker.inputValue(),'first');
  } finally {round.release();}
  await page.getByRole('heading',{name:s.projectName,exact:true}).waitFor();
  assert.equal(await picker.inputValue(),'first');
});

test('等待本地交接回执期间返回场次历史，迟到回执保留当前页面',options,async t=>{
  const {context,spaces,holdNext,writes}=await fixture(t);
  const page=await context.newPage(),s=spaces.orgbravo;
  await page.goto(origin+'/#history');
  await page.getByRole('row').filter({hasText:s.local.anchor}).getByRole('button',{name:'查看场次'}).click();
  await page.getByRole('link',{name:'判断与操作',exact:true}).click();
  await page.getByRole('button',{name:'场次控制',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'结束监控',exact:true}).click();
  const confirm=dialog.getByRole('button',{name:'结束并交回人工',exact:true});
  const submit=await confirm.elementHandle(),receipt=holdNext('orgbravo','stop');
  try {
    await confirm.click();
    await receipt.entered;
    await page.goBack();
    await page.goBack();
    await page.getByRole('heading',{name:'场次历史',exact:true}).waitFor();
  } finally {receipt.release();}
  await page.waitForFunction(node=>!node.disabled,submit);
  assert.equal(page.url(),origin+'/#history');
  assert.deepEqual(writes.map(({owner,body})=>[owner,body]),[['orgbravo',{sessionId:localId,closeProjects:false}]]);
  assert.equal(spaces.orgalpha.local.status,'running');
});
