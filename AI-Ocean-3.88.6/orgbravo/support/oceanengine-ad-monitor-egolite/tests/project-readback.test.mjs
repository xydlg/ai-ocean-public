import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {captureProjectReadback} from '../scripts/project-readback.mjs';

const url = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=123';
const opts = {accountId:'123', timeZone:'UTC', revision:4, projectIds:['1','3']};
const entry = (id, switchOn) => ({id,switchOn});

function fixture(t, {pages = [[entry('1', false),entry('2', true)],[entry('3', true)]],
  address = url, first = 1, realClock = false, mutate = view => view} = {}) {
  let current = first;
  let clock = Date.parse('2026-01-12T08:00:00Z');
  if (!realClock) t.mock.method(Date, 'now', () => (clock += 300));
  const day = realClock ? new Date().toISOString().slice(0,10) : '2026-01-12';
  const actions = [];
  let beforeReload;
  const page = {
    async url() { return address; },
    async reload() { beforeReload ??= clock; actions.push('reload'); },
    async click(selector) {
      if (selector.includes('next-icon')) { current++; actions.push('next'); }
      else if (selector.endsWith('li:text-is("1")')) { current = 1; actions.push('first'); }
      else throw new Error('Unexpected browser mutation');
    },
    async evaluate(fn, args) {
      assert.equal(fn.name, 'tableSnapshot');
      assert.equal(args.kind, 'projects');
      assert.equal(args.details, false);
      const total = pages.flat().length;
      return mutate({url:address, account:'123', start:day, end:day, scopeKnown:true,
        status:'不限', items:[], search:'', busy:false, pagerKnown:true, total, size:2,
        page:current, updated:'01-12 08:00更新', sortKey:'[]', hasNext:current < pages.length, empty:!total,
        rows:pages[current - 1].map(({id,switchOn}) => args.readbackIds.includes(id) ? {id,switchOn} : {id}),
      }, actions);
    },
  };
  return {page,actions, beforeReload:() => beforeReload};
}

test('完整回读回到首页，纳入零消耗项目开关，仅返回已登记项目并记录扫描开始时间', async t => {
  const f = fixture(t, {first:2});
  const proof = await captureProjectReadback(f.page, {...opts, otherProjectIds:['2']});
  assert.deepEqual(f.actions,['reload','first','next','reload','first','next']);
  assert.deepEqual(proof.projects,[{id:'1',switch:'off'},{id:'3',switch:'on'}]);
  assert.deepEqual(proof.unlistedProjectIds,[]);
  assert.equal(proof.accountId,opts.accountId);
  assert.equal(proof.revision,4);
  assert.equal(proof.complete,true);
  assert.equal(Date.parse(proof.capturedAt),f.beforeReload());
});

test('翻到后页时首页开关被外部重开，更新时间和项目数不变仍拒绝确认', async t => {
  let reopened = false;
  const f = fixture(t,{pages:[[entry('1',false),entry('2',false)],[entry('3',false)]], mutate(view,actions) {
    if (actions.includes('next')) reopened = true;
    if (view.page === 1 && reopened) return {...view,rows:view.rows.map(row =>
      row.id === '1' ? {...row,switchOn:true} : row)};
    return view;
  }});
  const proof = await captureProjectReadback(f.page,{...opts,otherProjectIds:['2']});
  assert.equal(proof.complete,false);
  assert.equal(f.actions.filter(action => action === 'reload').length,2);
  assert.deepEqual(proof.projects,[{id:'1',switch:'on'},{id:'3',switch:'off'}]);
  assert.match(proof.evidence,/两次独立刷新/);
});

test('对照整份清单的 ID、顺序、排序和总数，二次读取缺页即待核', async t => {
  const changes = [
    ['未知项目替换',v => v.page===1 ? {...v,rows:[v.rows[0],{id:'5'}]} : v],
    ['同页顺序变化',v => v.page===1 ? {...v,rows:[...v.rows].reverse()} : v],
    ['排序字段变化',v => ({...v,sortKey:'different'})],
    ['总数变化',v => ({...v,total:4,rows:v.page===2 ? [...v.rows,{id:'5'}] : v.rows})],
    ['第二遍缺项',v => v.page===2 ? {...v,rows:[]} : v],
  ];
  for (const [title,change] of changes) await t.test(title,async t => {
    const f = fixture(t,{mutate:(view,actions) => actions.filter(a => a==='reload').length===2 ? change(view) : view});
    const proof = await captureProjectReadback(f.page,{...opts,otherProjectIds:['2','5']});
    assert.equal(proof.complete,false);
  });
});

test('未归属、清单缺项和未知开关均保留待核，空清单需对账', async t => {
  const cases = [
    ['未归属',{},opts,['2']],
    ['已登记未找到',{},{...opts,projectIds:['9'],otherProjectIds:['1','2','3']},[]],
    ['开关未知',{pages:[[entry('1',null)]]},{...opts,projectIds:['1']},[]],
    ['空清单有平台项目',{pages:[[entry('9',false)]]},{...opts,projectIds:[]},['9']],
  ];
  for (const [title,setup,config,unknown] of cases) await t.test(title,async t => {
    const proof = await captureProjectReadback(fixture(t,setup).page,config);
    assert.equal(proof.complete,false);
    assert.deepEqual(proof.unlistedProjectIds,unknown);
    assert.ok(proof.projects.every(row => config.projectIds.includes(row.id)));
  });
  await t.test('已证实的空账户',async t => {
    const proof = await captureProjectReadback(fixture(t,{pages:[[]]}).page,{...opts,projectIds:[]});
    assert.equal(proof.complete,true);
    assert.deepEqual(proof.projects,[]);
  });
});

test('错误账户、非全量范围、搜索和日期不改动页面', async t => {
  for (const [field,value] of [['account','999'],['status','投放中'],['items',['消耗 ≥ 0.1']],
    ['search','some-id'],['start','2026-01-11'],['scopeKnown',false]]) await t.test(field,async t => {
    const f = fixture(t,{mutate:view => ({...view,[field]:value})});
    assert.equal((await captureProjectReadback(f.page,opts)).complete,false);
    assert.deepEqual(f.actions,[]);
  });
  await t.test('未知 URL 约束',async t => {
    const f = fixture(t,{address:url + '&filter=%7B%22cost%22%3A1%7D'});
    assert.equal((await captureProjectReadback(f.page,opts)).complete,false);
    assert.deepEqual(f.actions,[]);
  });
});

test('页码与明细异步、重复项目、范围变化或总数变化不能形成证明', async t => {
  for (const [title,patch] of [
    ['重复项目',{rows:[entry('1',false)]}],['跨页改总数',{total:4}],['页码未前进',{page:1}],
    ['少一条',{rows:[]}],['换户',{account:'888'}],['排序改变',{sortKey:'changed'}],['更新标志变化',{updated:'01-12 08:02更新'}],
  ]) await t.test(title,async t => {
    const f = fixture(t,{mutate:view => view.page===2 ? {...view,...patch} : view});
    const proof = await captureProjectReadback(f.page,{...opts,otherProjectIds:['2']});
    assert.equal(proof.complete,false);
    assert.ok(proof.evidence);
  });
});

test('DOM 读数要求顶栏和范围控件唯一，只读取本场项目的可见开关', async t => {
  const {inspectTable, projectRoot} = await import('../scripts/zhiqing-ego.mjs');
  function el(text = '') {
    return {innerText:text, textContent:text, value:'', getAttribute:() => null, matches:() => false, closest:() => null,
      getBoundingClientRect:() => ({width:100,height:20}), nodes:new Map(),
      querySelectorAll(selector) { return this.nodes.get(selector) ?? []; },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }};
  }
  const doc = el(), root = el(), date = el(), pager = el();
  const nav = '.navigator-ocean-navigator-user-account-info-description-default', header = el('当前户 ID：123');
  const bind = (node,selector,...values) => node.nodes.set(selector,values);
  bind(doc,projectRoot,root);
  bind(doc,'.oc-promotion-tool-bar',date);
  bind(doc,nav,header);
  for (const label of ['请选择开始日期','请选择结束日期']) {
    bind(date,'input[placeholder="' + label + '"]',Object.assign(el(),{value:'2026-01-12'}));
  }
  bind(root,'input[placeholder="输入项目ID或名称后回车搜索"]',el());
  bind(root,'.oc-row-cascader input[readonly]',Object.assign(el(),{value:'不限'}));
  bind(root,'[data-e2e="project_more_filter__promotionMoreFilter"] button',el());
  const title = el('项目名称'), head = Object.assign(el(),{cells:[title]});
  title.parentElement = head;
  bind(root,'.ovui-table__head-wrapper thead .ovui-th',title);
  bind(root,'.ovui-pagination',pager);
  bind(pager,'.ovui-page-total',el('共 2 条记录'));
  bind(pager,'.ovui-page-turner__item--active',el('1'));
  bind(pager,'.ovui-page-select input',Object.assign(el(),{value:'10 条/页'}));
  const readIds = [];
  function row(id) {
    const marker = el('ID：' + id), record = Object.assign(el(),{cells:[marker]});
    bind(record,'.oc-promotion-product-adinfo-id-wrap',marker);
    const toggle = Object.assign(el(),{classList:{contains:() => false}});
    bind(toggle,'.ovui-switch__thumb--to-unchecked',el());
    const selector = 'td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]';
    bind(record,selector,toggle);
    const query = record.querySelectorAll.bind(record);
    record.querySelectorAll = key => { if (key === selector) readIds.push(id); return query(key); };
    return record;
  }
  bind(root,'.ovui-table__body-wrapper tbody',Object.assign(el(),{rows:[row('1'),row('2')]}));
  const originals = new Map();
  for (const [name,value] of [['document',doc],['location',{href:url}]]) {
    originals.set(name,Object.getOwnPropertyDescriptor(globalThis,name));
    Object.defineProperty(globalThis,name,{value,configurable:true});
  }
  t.after(() => { for (const [name,value] of originals) {
    if (value) Object.defineProperty(globalThis,name,value);
    else delete globalThis[name];
  }});
  const browserPage = {evaluate:(fn,args) => fn(args)};
  const read = () => inspectTable(browserPage,'projects',false,false,['1']);
  const proof = await read();
  assert.equal(proof.scopeKnown,true);
  assert.equal(proof.pagerKnown,true);
  assert.equal(proof.size,10);
  assert.deepEqual(proof.rows,[{id:'1',switchOn:false},{id:'2'}]);
  assert.deepEqual(readIds,['1']);
  bind(doc,nav,header,el('其他户 ID：456'));
  assert.equal((await read()).scopeKnown,false);
});

test('刷新采集的原始 JSON 可直接登记到 Python 场次，归属确认前保持待核', async t => {
  const home = mkdtempSync(join(tmpdir(),'oe-readback-'));
  t.after(() => rmSync(home,{force:true,recursive:true}));
  const scripts = fileURLToPath(new URL('../../oceanengine-ad-monitor-egolite-02e/scripts/',import.meta.url));
  const env = {...process.env,CODEX_HOME:home,PYTHONDONTWRITEBYTECODE:'1'};
  delete env.OCEANENGINE_KNOWLEDGE_DB;
  env.OCEANENGINE_PROJECT_DIR = fileURLToPath(new URL('../../../',import.meta.url));
  const command = (script,args,packet) => JSON.parse(execFileSync('python3',[join(scripts,script),...args],{
    cwd:home, env, encoding:'utf8', timeout:15000, input:packet === undefined ? undefined : JSON.stringify(packet),
  }));
  const scene = ['--session','proof'];
  command('session.py',['start','--anchor','测试','--accounts','123','--session-id','proof','--time-zone','UTC','--autopilot']);
  const inventory = command('session.py',['inventory',...scene,'--account','123'],{projects:[],evidence:'合成空清单'});
  command('action_log.py',['stop-delivery',...scene]);
  const read = extra => captureProjectReadback(fixture(t,{pages:[[entry('7',true)]],realClock:true}).page,
    {...opts, revision:inventory.revision, projectIds:[], ...extra});
  const register = proof => command('session.py',['readback',...scene,'--account','123'],proof);
  const pending = register(await read({}));
  assert.equal(pending.platformStopVerified,false);
  assert.deepEqual(pending.accounts[0].unlistedProjectIds,['7']);
  const complete = register(await read({otherProjectIds:['7']}));
  assert.equal(complete.platformStopVerified,true);
  assert.deepEqual(complete.accounts[0].unlistedProjectIds,[]);
});
