import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture, captureLegacy, readLegacySpace, setEnabled, verifyStopped } from '../src/dashboard/platform.mjs';
import { browserStep, inspectOrClick, readSwitch } from '../src/dashboard/platform-page.mjs';

const request = {accountId:'101', projectId:'0202', anchor:'离线测试', timeZone:'UTC', key:'demo1',
  source:'manual', enabled:false, expected:true, checkAllowed:() => true};
const url = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=101&filter=%7B%7D';
const path = name => fileURLToPath(new URL('../' + name, import.meta.url));

function testHome(t) {
  const directory = mkdtempSync(join(tmpdir(),'dashboard-ledger-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    rmSync(directory,{recursive:true,force:true});
  });
}

function controller(initial = true) {
  const ui = {state:initial, events:[], disabled:false, loseClickAck:false, unavailable:false};
  ui.useAccount = async (_request, run) => run(async (command, args) => {
    ui.events.push(command);
    if (ui.unavailable) throw new Error('人工接管页面');
    if (command === 'read') return {observed:ui.state,disabled:ui.disabled};
    assert.equal(command,'click');
    assert.equal(args.projectId,'0202');
    ui.clickDeadline = args.expiresAt;
    ui.clickAt=Date.now();
    ui.validForMs=args.validForMs;
    if (args.expected !== ui.state || ui.disabled) return {clicked:false};
    ui.state = !ui.state;
    if (ui.loseClickAck) throw new Error('提交后断线');
    return {clicked:true};
  });
  return ui;
}

test('手工使用原单笔收据，刷新后核实；同键重启不重复点击', async t => {
  testHome(t);
  const ui = controller();
  assert.equal((await setEnabled(request,ui)).status,'verified');
  assert.deepEqual(ui.events,['read','click','read']);
  const prior = JSON.parse(execFileSync('python3',[path('skills/oceanengine-ad-control-01/scripts/single_action.py'),
    'inspect','--key',request.key],{encoding:'utf8',env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}}));
  assert.equal(prior.receipt.status,'verified');
  assert.equal((await setEnabled(request,ui)).status,'verified');
  await assert.rejects(setEnabled({...request,projectId:'202'},ui),/不一致/u);
  assert.deepEqual(ui.events,['read','click','read']);
});

test('提交后失联时阻塞同字段新键，原键只刷新；查不到目标仍待核', async t => {
  testHome(t);
  const ui = controller();
  ui.loseClickAck = true;
  assert.equal((await setEnabled(request,ui)).status,'uncertain');
  assert.equal((await setEnabled({...request,key:'new'},ui)).status,'skipped');
  ui.state = true;
  assert.equal((await setEnabled({...request,reconcileOnly:true},ui)).status,'uncertain');
  ui.state = false;
  assert.equal((await setEnabled({...request,reconcileOnly:true},ui)).status,'verified');
  assert.equal(ui.events.filter(k => k === 'click').length,1);
});

test('执行日志分开记录提交前原值、页面未点击和独立刷新的目标值',async t=>{
  testHome(t);
  const events=[];
  let observed=true;
  const attempt={...request,onBrowserObservation:(phase,value)=>events.push([phase,value]),
    onBrowserCommit:()=>{events.push(['dispatched']);return clicked=>events.push(['browser',clicked]);}};
  const useAccount=(_request,run)=>run(async command=>{
    if (command==='read') return {observed,disabled:false};
    assert.equal(command,'click');
    observed=false;
    return {clicked:false};
  });
  assert.equal((await setEnabled(attempt,{useAccount})).status,'unchanged');
  assert.deepEqual(events,[['precheck',true],['dispatched'],['browser',false],['readback',false]]);
  await setEnabled({...attempt,reconcileOnly:true},{useAccount});
  assert.equal(events.length,4,'复用既有收据不会产生新的浏览器回读证据');
});

test('旧值改变、权限撤回、禁用、恢复缺失收据时均不会点击', async t => {
  testHome(t);
  const ui = controller(false);
  assert.equal((await setEnabled(request,ui)).status,'unchanged');
  ui.state = true;
  ui.disabled = true;
  assert.equal((await setEnabled({...request,key:'disabled'},ui)).status,'skipped');
  ui.disabled = false;
  let validations = 0;
  const revoked = await setEnabled({...request,key:'revoked',checkAllowed:() => ++validations === 1},ui);
  assert.equal(revoked.status,'skipped');
  assert.equal(validations,2);
  assert.equal((await setEnabled({...request,key:'never',reconcileOnly:true},ui)).status,'skipped');
  assert.equal(ui.events.filter(k => k === 'click').length,0);
});

test('自动与收场使用真实场次授权、两轮采样和原开关收据，全场关可接纳未知原值', async t => {
  testHome(t);
  const scripts = path('support/oceanengine-ad-monitor-egolite-02e/scripts/');
  const fixtures = path('support/oceanengine-ad-monitor-egolite-02e/tests/');
  const bootstrap = 'import sys\nfrom types import SimpleNamespace\nsys.path[:0]=sys.argv[1:]\n'
    + 'import action_log as a, action_fixture as f, session as s\n'
    + 'with a.connect() as db:\n'
    + ' c=s.start(db, SimpleNamespace(session_id="scene", anchor="离线测试", accounts="101", time_zone=f.fixture_zone(),first_order_yuan=None,autopilot=True))\n'
    + ' f.seed(db,c,{"101":[{"id":"0202"}]})';
  const env = {...process.env,PYTHONDONTWRITEBYTECODE:'1'};
  execFileSync('python3',['-c',bootstrap,scripts,fixtures],{env});
  const ui = controller();
  const auto = {...request,source:'auto',sessionId:'scene',roundId:'r1',expiresAt:Date.now()+7000};
  assert.equal((await setEnabled({...auto,roundId:'unknown',key:'wrong-round'},ui)).status,'skipped');
  assert.equal((await setEnabled(auto,ui)).status,'verified');
  // Synchronous receipt consumption may shorten the usable whole-millisecond
  // window. The actual dispatch must still fit BOTH original and local fences.
  assert.ok(Number.isSafeInteger(ui.validForMs) && ui.validForMs>0 && ui.validForMs<=7000);
  assert.ok(ui.clickAt<ui.clickDeadline && ui.clickDeadline<=auto.expiresAt);
  assert.ok(ui.clickDeadline-ui.clickAt<=ui.validForMs);
  ui.state = true;
  const close = {...request,key:'finish',source:'close',sessionId:'scene',expected:null};
  assert.equal((await setEnabled(close,ui)).status,'skipped');
  execFileSync('python3',[join(scripts,'action_log.py'),'stop-delivery','--session','scene','--key','end'],{env});
  assert.equal((await setEnabled(close,ui)).status,'verified');
  assert.equal(ui.events.filter(k => k === 'click').length,2);
});

test('定时采集默认不接回用户空间；显式交回及错误附原空间编号', async () => {
  const options = [];
  let releases = 0;
  const make = opts => {
    options.push(opts);
    return {spaceId:11,releaseScheduled:async () => {releases++;},readRound:async args => {
      assert.equal(args.funnel,true);
      if (!opts.resumeControl) throw new Error('人工操作中');
      return {accountId:'101',projects:[]};
    }};
  };
  await assert.rejects(capture(request,make), e => e.spaceId === 11);
  assert.equal((await capture({...request,spaceId:11,resumeControl:true},make,async () => {})).accountId,'101');
  assert.deepEqual(options,[{scheduledRead:true,spaceId:undefined,resumeControl:false},{scheduledRead:true,spaceId:11,resumeControl:true}]);
  assert.equal(releases,2);
  await assert.rejects(browserStep({listTaskSpaces:async () => [{id:11,name:'A',ownership:'user'}],
    taskSpace:async () => assert.fail('人工控制时不访问标签')},{spaceId:11,spaceName:'A'}),e => e.code === 'EGO_USER_CONTROL');
});

test('双版只读采样的智擎读取仅使用可见漏斗列', async () => {
  const make = options => ({
    async readRound(args) {
      assert.equal(options.resumeControl,false);
      assert.equal(args.funnel,'visible');
      return {accountId:args.accountId,projects:[]};
    },
    async releaseScheduled() {},
  });
  assert.equal((await capture({...request,browserEdition:'zhiqing'}, make)).accountId,request.accountId);
  await assert.rejects(capture({...request,browserEdition:'unknown'}, make),/未知/u);
});

test('工作台基础业绩不读取漏斗，入选项目的全量素材与消耗筛选继续传入', async () => {
  const make=()=>({async readRound(options) {
    assert.equal(options.funnel,false);
    assert.equal(options.fullData,true);
    assert.equal(options.positiveSpendOnly,true);
    assert.equal(options.includePayments,false);
    return {accountId:request.accountId,projects:[]};
  },async releaseScheduled() {}});
  await capture({...request,browserEdition:'zhiqing',fullData:true,positiveSpendOnly:true,includePayments:false,includeFunnel:false},make);
});

test('已授权的智擎采集保留漏斗读取契约，标准版不能进入操作和回读执行器',async()=>{
  const make=()=>({async readRound({funnel}) {
    assert.equal(funnel,true);
    return {accountId:request.accountId,projects:[]};
  },async releaseScheduled() {}});
  await capture({...request,browserEdition:'zhiqing',projectIds:[request.projectId]},make);
  const legacy={...request,browserEdition:'legacy'};
  await assert.rejects(setEnabled(legacy),/智擎项目/u);
  await assert.rejects(verifyStopped(legacy),/智擎项目/u);
});

test('标准版只读复用本户独立空间，每次验证控制权、代理标签和完整户号', async () => {
  const scope={accountId:request.accountId,timeZone:request.timeZone,spaceName:'标准版测试空间'};
  let spaces=[],tabs=[{label:'p1',openedBy:'agent',url:'chrome://new-tab-page/'}],handle,reads=0;
  const page={};
  const task={name:scope.spaceName,spaceId:83,ownership:'agent',tabs:async()=>tabs,page:label=>{
    assert.equal(label,'p1');
    return page;
  }};
  const api={listTaskSpaces:async()=>spaces,taskSpace:async ref=>{handle=ref;return task;}};
  const read=async(tab,opts)=>{
    reads++;
    assert.equal(tab,page);
    assert.deepEqual(opts,{accountId:scope.accountId,timeZone:scope.timeZone});
    return 'read';
  };
  const collect=()=>readLegacySpace(api,scope,read);
  assert.equal(await collect(),'read');
  assert.equal(handle,scope.spaceName);
  const entry={id:83,name:scope.spaceName,ownership:'agent'};
  spaces=[entry];
  const listUrl='https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=';
  tabs[0].url=listUrl+scope.accountId;
  assert.equal(await collect(),'read');
  assert.equal(handle,83);
  for (const url of [listUrl+'0101', listUrl+'101&aadvid=101', 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=101']) {
    tabs[0].url=url;
    await assert.rejects(collect,/未显示本户旧版列表/u);
  }
  tabs[0].url=listUrl+scope.accountId;
  tabs[0].openedBy='unknown';
  await assert.rejects(collect,/专用标签/u);
  tabs[0].openedBy='agent';
  tabs.push({...tabs[0],label:'p2'});
  await assert.rejects(collect,/专用标签/u);
  tabs.pop();
  for (const ownership of ['agentDelegatedToUser','user']) {
    handle=null;
    spaces=[{...entry,ownership}];
    await assert.rejects(collect,/用户控制/u);
    assert.equal(handle,null);
  }
  spaces=[entry,entry];
  await assert.rejects(collect,/重名/u);
  spaces=[entry];
  task.ownership='user';
  await assert.rejects(collect,/绑定/u);
  delete task.ownership;
  assert.equal(await collect(),'read');
  assert.equal(reads,3);
});

test('标准版采样复用独立户号指纹，成功、取消及失败均释放账户锁', async t => {
  testHome(t);
  const raw={edition:'旧版',accountId:request.accountId,date:'2026-11-28',units:[],totalCount:0};
  const names=[];
  const read=async({accountId,spaceName},signal)=>{
    signal?.throwIfAborted();
    names.push(spaceName);
    return {...raw,accountId};
  };
  await assert.rejects(captureLegacy(request,async()=>{throw new Error('单元读取失败');}),/单元读取失败/u);
  const before=await captureLegacy(request,read);
  assert.ok(Number.isFinite(Date.parse(before.capturedAt)));
  assert.deepEqual(before.units,[]);
  assert.equal(before.edition,'旧版');
  await assert.rejects(captureLegacy(request,async()=>({...raw,accountId:'0101'})),/本户/u);
  const abort=new AbortController();
  await assert.rejects(captureLegacy({...request,signal:abort.signal},async()=>{
    abort.abort();
    return raw;
  }),{name:'AbortError'});
  await captureLegacy(request,read);
  await captureLegacy({...request,accountId:'0101'},read);
  assert.equal(names[0],names[1]);
  assert.notEqual(names[0],names[2]);
});

test('生产版分派通过离线 CLI 调用旧版 readLegacyRound，导航前截断', async t => {
  testHome(t);
  const directory=process.env.CODEX_HOME;
  const priorPath=process.env.PATH;
  const fakeCli=`#!/usr/bin/env node
const assert=require('node:assert/strict');
assert.deepEqual(process.argv.slice(2,4),['nodejs','-e']);
let spaces=[];
globalThis.listTaskSpaces=async()=>spaces;
globalThis.taskSpace=async name=>{
  assert.equal(name,'离线测试-标准版');
  spaces=[{id:8,name,ownership:'agent'}];
  return {spaceId:8,name,ownership:'agent',
  tabs:async()=>[{label:'p1',openedBy:'agent',url:'about:blank'}],
  page:()=>({url:async()=>'about:blank',goto:async url=>{
    assert.equal(new URL(url).searchParams.get('aadvid'),'101');
    throw new Error('在旧版采集器导航前离线拦截');
  }})};
};
new (Object.getPrototypeOf(async()=>{}).constructor)(process.argv[4])().catch(()=>{process.exitCode=1;});
`;
  writeFileSync(join(directory,'ego-browser'),fakeCli,{mode:0o700});
  const python=execFileSync('python3',['-I','-c','import sys; print(sys.executable)'],{encoding:'utf8'}).trim();
  symlinkSync(python,join(directory,'python3'));
  symlinkSync(process.execPath,join(directory,'node'));
  process.env.PATH=directory;
  t.after(()=>{process.env.PATH=priorPath;});
  await assert.rejects(capture({...request,browserEdition:'legacy'}),/在旧版采集器导航前离线拦截/u);
});

test('无消耗筛选逐页找到完整 ID，相近 ID 不匹配；结算将原始清单交给刷新核验', async () => {
  let current = 1;
  const pages = [['202'],['0202']];
  const day = '2026-12-01';
  const page = {url:async () => url, reload:async () => {current=1;},click:async () => {current++;},
    evaluate:async (fn, args) => {
      if (fn.name === 'landing') return true;
      if (fn.name === 'tableSnapshot') return {url,account:'101',start:day,end:day,scopeKnown:true,pagerKnown:true,busy:false,
        page:current,search:'',status:'不限',items:[],total:2,size:1,hasNext:current === 1,rows:pages[current-1].map(id => ({id})),updated:'12-01 09:30更新'};
      assert.equal(fn,inspectOrClick);
      assert.equal(current,2); assert.equal(args.click,false);
      return {observed:false,disabled:false};
    }};
  assert.equal((await readSwitch(page,{...request,day})).observed,false);
  const proof = {accountId:'101',complete:false,unlistedProjectIds:['202']};
  const result = await verifyStopped({...request,revision:1,projectIds:['0202']}, (_scope,run) => run((action,args) => {
    assert.equal(action,'verify'); assert.deepEqual(args.otherProjectIds,[]); return proof;
  }));
  assert.deepEqual(result,proof);
  await assert.rejects(verifyStopped({...request,revision:1,projectIds:['0202'],otherProjectIds:['0202']}),/重叠/u);
});

test('条件点击只接受指定账户及项目完整 ID、预期旧值与可用控件', t => {
  let clicks = 0;
  const element = (props = {}) => ({getBoundingClientRect:() => ({width:10,height:10}),querySelectorAll:() => [],...props});
  const control = element({on:true,disabled:false,classList:{contains:() => control.on},querySelector:() => control.on ? null : element(),
    closest:() => control.disabled ? control : null,click:() => {clicks++;}});
  const switchSelector = 'test-switch';
  const row = element({querySelectorAll:sel => sel === switchSelector ? [control] : []});
  const marker = element({innerText:'ID：0202',closest:() => row});
  const values = {'input[placeholder="输入项目ID或名称后回车搜索"]':'','.oc-row-cascader input[readonly]':'不限',
    'input[placeholder="请选择开始日期"]':'2026-12-01','input[placeholder="请选择结束日期"]':'2026-12-01'};
  const table = element({querySelectorAll:sel => sel === '.oc-promotion-product-adinfo-id-wrap' ? [marker] :
    Object.hasOwn(values,sel) ? [element({value:values[sel]})] : []});
  const header = element({innerText:'ID：101'});
  const doc = {querySelectorAll:sel => ['test-root','.oc-promotion-tool-bar'].includes(sel) ? [table] :
    sel === '.navigator-ocean-navigator-user-account-info-description-default' ? [header] : []};
  const globals = {document:doc,location:{href:url},getComputedStyle:() => ({visibility:'visible'})};
  for (const [k,v] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{value:v,configurable:true});
    t.after(() => { if (old) Object.defineProperty(globalThis,k,old); else delete globalThis[k]; });
  }
  const input = {...request,rootSelector:'test-root',switchSelector,day:'2026-12-01',expiresAt:Date.now()+8000,click:true};
  assert.throws(() => inspectOrClick({...input,accountId:'102'}),/账户/u);
  assert.throws(() => inspectOrClick({...input,projectId:'202'}),/项目行/u);
  assert.equal(inspectOrClick({...input,expiresAt:0}).clicked,false);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  assert.equal(inspectOrClick({...input,expiresAt:now}).clicked,false);
  assert.equal(inspectOrClick({...input,expiresAt:undefined}).clicked,false);
  assert.equal(inspectOrClick({...input,expected:false}).clicked,false);
  control.disabled = true; assert.equal(inspectOrClick(input).clicked,false);
  control.disabled = false; assert.equal(inspectOrClick(input).clicked,true);
  assert.equal(clicks,1);
});

test('显式重绑须原编号已消失、名称及本户安全原页唯一，认错候选则交回', async () => {
  const req = {operation:'rebind',accountId:'101',spaceName:'A',spaceId:7,priorId:2};
  let returned = 0, claimed = 0, safe = false;
  const api = {
    listTaskSpaces:async () => [{name:'A',id:7,ownership:'user'}],
    taskSpace:async () => assert.fail('用户空间应显式领取'),
    claimTaskSpace:async () => {
      claimed++;
      return {tabs:async () => [{url,label:'p1',openedBy:'unknown'}],
        page:() => ({evaluate:async () => safe}),handOff:async () => {returned++;}};
    },
  };
  await assert.rejects(browserStep({...api,listTaskSpaces:async () => [...await api.listTaskSpaces(),{id:2,name:'old'}]},req),/原空间/u);
  assert.equal(claimed,0);
  await assert.rejects(browserStep(api,req),/标签顶栏/u);
  assert.equal(returned,1);
  safe = true;
  assert.deepEqual(await browserStep(api,req),{spaceId:7});
  assert.equal(claimed,2);
});
