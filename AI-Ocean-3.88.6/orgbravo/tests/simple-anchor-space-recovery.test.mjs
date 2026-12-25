import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {capture as capturePlatform} from '../src/dashboard/platform.mjs';
import {createAnchorCapture} from '../src/simple/anchor-capture.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const first = {company: 'orgalpha', accountId: '0193456789012345678'};
const second = {...first, accountId: '0193456789012345679'};
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const name = account => (account.anchorName ?? '投放 ' + account.accountId) + '-智擎版';
const previous = {id: 17, name: '已登记旧空间', ownership: 'agent', accountId: first.accountId};
const options = {anchor: '投放 ' + first.accountId, timeZone: 'Asia/Shanghai', browserEdition: 'zhiqing', fullData: true};

// The production stdin program and selector run against a simulated Ego SDK.
async function fakeEgo() {
  const fs = require('node:fs'), {join} = require('node:path'), assert = require('node:assert/strict');
  const file = name => join(process.env.CODEX_HOME, name);
  const read = key => JSON.parse(fs.readFileSync(file(key), 'utf8'));
  const put = (key, value) => fs.writeFileSync(file(key), JSON.stringify(value));
  assert.deepEqual(process.argv.slice(2), ['nodejs']);
  const program = fs.readFileSync(0, 'utf8');
  const items = program.includes('"positiveSpendOnly":true') ? ['项目消耗：大于等于 0.1 元'] : [];
  const [, accountId] = /"accountId":"(\d+)"/u.exec(program);
  const append = (kind, value) => fs.appendFileSync(file('events'), JSON.stringify([kind, accountId, value ?? null]) + '\n');
  globalThis.listTaskSpaces = async () => {
    const n = read('lookups');
    put('lookups', n + 1);
    append('list');
    return read('settings').snapshots?.[n] ?? read('spaces');
  };
  globalThis.claimTaskSpace = async id => { append('claim', id); assert.fail('手动取数不得接回控制'); };
  globalThis.takeOverTaskSpace = async id => { append('takeover', id); assert.fail('手动取数不得夺回控制'); };
  globalThis.taskSpace = async (key,options) => {
    assert.equal(options,undefined,'标准版与盘点的只读配置不能用于智擎调控绑定');
    const spaces = read('spaces');
    const existing = typeof key === 'number';
    append(existing ? 'open' : 'create', key);
    if (!existing && read('settings').failCreate) throw new Error('模拟创建失败');
    const entry = existing ? spaces.find(row => row.id === key) : spaces.find(row => row.name === key) ??
      {id: Math.max(79, ...spaces.map(row => row.id)) + 1, name: key, ownership: 'agent', accountId};
    assert.equal(entry.ownership, 'agent');
    if (!spaces.includes(entry)) put('spaces', [...spaces, entry]);
    if (!existing && read('settings').failAfterCreate) throw new Error('模拟新建完成但回执丢失');
    const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'}).format(Date.now());
    const path = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=';
    let url = existing ? path + entry.accountId + '&filter=%7B%7D' : 'about:blank';
    const page = {
      label: 'p1', url: async () => url, reload: async () => {},
      async goto(address) {
        assert.equal(new URL(address).searchParams.get('aadvid'), accountId);
        append('navigate');
        url = address;
      },
      async evaluate(fn) {
        if (fn.name === 'recognizeLogin') return {url, needsLogin: entry.login === true};
        if (fn.name === 'readDate') return [day, day];
        if (fn.name === 'readFilter') return {status:'不限', search:'', items};
        if (fn.name === 'projectSurface') return {ready: true, empty: true, names: [], total: 0};
        if (fn.name === 'readPage') return ['项目名称', '直播间曝光人数', '进入直播间人数', '商品曝光人数',
          '商品点击人数', '付款成交人数', '进房率', '商品曝光率', '商品点击率', '点击支付率'];
        if (fn.name === 'tableSnapshot' && read('settings').failRead) throw new Error('模拟读取失败');
        if (fn.name === 'tableSnapshot') return {url, account: accountId, start: day, end: day, scopeKnown: true, pagerKnown: true,
          busy: false, empty: true, firstRowReady: false, rowKeys: '', items, search: '', status: '不限', total: 0,
          page: 1, size: 10, hasNext: false, signature: 'empty', rows: [], records: []};
        assert.fail('未建模的页面读取 ' + fn.name);
      },
    };
    return {spaceId: entry.id, name: entry.name, tabs: async () => [{label: 'p1', openedBy: 'agent', url}],
      page: () => page, handOff: async () => append('handoff', entry.id)};
  };
  await new (Object.getPrototypeOf(async () => {}).constructor)(program)();
}

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'ocean-space-recovery-'));
  const file = name => join(folder, name);
  const write = (key, value) => writeFileSync(file(key), JSON.stringify(value));
  const oldPath = process.env.PATH, oldHome = process.env.CODEX_HOME;
  const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], {encoding: 'utf8'}).trim();
  symlinkSync(python, file('python3'));
  symlinkSync(process.execPath, file('node'));
  writeFileSync(file('ego-browser'), '#!/usr/bin/env node\n(' + fakeEgo.toString() + ')().catch(e => {console.error(e);process.exitCode=1;});\n',
    {mode: 0o700});
  process.env.PATH = folder;
  process.env.CODEX_HOME = folder;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    rmSync(folder, {recursive: true, force: true});
  });
  write('spaces', []);
  write('settings', {});
  write('lookups', 0);
  writeFileSync(file('events'), '');
  return {write, events: () => readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))};
}

async function saveBinding(account, space) {
  const lease = await openAccountSpace(account.accountId);
  try {
    await lease.save({spaceId: space.id, spaceName: space.name, preferredName: '旧主播 · 智擎版', retained: true});
  } finally { await lease.release(); }
}

async function binding(account) {
  const lease = await openAccountSpace(account.accountId);
  try { return lease.record; }
  finally { await lease.release(); }
}

async function waitFor(read) {
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('等待模拟浏览器读数超时');
}

test('1.01 后台为已消失的本户空间重建一次并复用，保留另一户的人工空间', {timeout: 15_000}, async t => {
  const f = fixture(t);
  await saveBinding(first, previous);
  const userSpace = {id: 18, name: '另一户已登记旧空间', accountId: second.accountId, ownership: 'user'};
  await saveBinding(second, userSpace);
  f.write('spaces', [userSpace]);
  const sources = createDataSources({
    clients: {orgalpha: {checkSharedAccounts: async ids => [first, second].some(account => account.accountId === ids[0])}},
    platform: {
      captureInventory({accountId, statDate, recoverMissingSpace}) {
        assert.equal(recoverMissingSpace, undefined);
        return {accountId, statDate, complete: true, projects: []};
      },
      capture(input) {
        if (input.browserEdition === 'zhiqing') return capturePlatform(input);
        assert.equal(input.recoverMissingSpace, undefined);
        return {edition: '旧版', accountId: input.accountId, date: calendar.format(Date.now()), fullData: true, spendFilterMinFen:10, totalCount: 0, units: []};
      },
    },
  });
  const pool = createAnchorCapture({sources, apiEnabled: false, intervals: {browser: 100}, onFrame() {}});
  try {
    const renamed={...first, anchorName:'新主播'};
    pool.setAccounts([renamed, second]);
    const edition = account => pool.read(account).browser.data?.browserEditions.standard;
    await waitFor(() => edition(first)?.status === 'empty' && edition(second)?.status === 'error');
    await waitFor(() => f.events().some(([kind, accountId, id]) => kind === 'open' && accountId === first.accountId && id === 80));
    assert.deepEqual(f.events().filter(([kind]) => kind === 'create'), [['create', first.accountId, name(renamed)]]);
    assert.equal(edition(second).status, 'error');
  } finally { await pool.close(); }
  assert.equal((await binding(first)).spaceId, 80);
  assert.equal((await binding(second)).spaceId, 18);
});

test('原 ID 仍在、同名、登录验证或本户标签不符时，手动读不重试和不夺回', async t => {
  const cases = [
    ['人工控制', {...previous, ownership: 'user'}, 'EGO_USER_CONTROL'],
    ['委托给用户', {...previous, ownership: 'agentDelegatedToUser'}, 'EGO_USER_CONTROL'],
    ['同名空间', {...previous, id: 27}, 'EGO_SPACE_REBIND_REQUIRED'],
    ['登录或验证码', {...previous, login: true}, 'EGO_LOGIN_REQUIRED'],
    ['原标签范围变化', {...previous, accountId: second.accountId}, 'EGO_PAGE_GONE'],
  ];
  for (const [label, entry, code] of cases) {
    await t.test(label, async sub => {
      const f = fixture(sub);
      f.write('spaces', [entry]);
      await saveBinding(first, previous);
      await assert.rejects(capturePlatform({...first, ...options, recoverMissingSpace: true}), {code});
      assert.equal(f.events().filter(([kind]) => kind === 'list').length, 1);
      assert.ok(f.events().every(([kind]) => !['create', 'claim', 'takeover'].includes(kind)));
      assert.equal((await binding(first)).spaceId, previous.id);
    });
  }
});

test('恢复时重新核对原 ID 和名称，失败保留编号使下一次后台读仍只查询旧空间', async t => {
  const f = fixture(t);
  await saveBinding(first, previous);
  const recovery = {...first, ...options, recoverMissingSpace: true};
  f.write('settings', {snapshots: [[], [{...previous, name: '重现但已改名'}]]});
  await assert.rejects(capturePlatform(recovery), {code: 'EGO_SPACE_REBIND_REQUIRED'});
  assert.deepEqual(f.events().map(([kind]) => kind), ['list', 'list']);
  f.write('settings', {failCreate: true});
  await assert.rejects(capturePlatform(recovery), /模拟创建失败/u);
  assert.equal(f.events().filter(([kind]) => kind === 'create').length, 1);
  assert.equal((await binding(first)).spaceId, previous.id);
  await assert.rejects(capturePlatform({...first, ...options}), {code: 'EGO_SPACE_GONE'});
  await assert.rejects(capturePlatform({...recovery, spaceId: previous.id}), {code: 'EGO_SPACE_GONE'});
  assert.equal(f.events().filter(([kind]) => kind === 'create').length, 1);
});

test('智擎同名多户各自复用账号工作区，重建时在主名被占下使用本户后缀',async t=>{
  const f=fixture(t), anchorName='同名主播';
  const args=account=>({...account,...options,anchor:anchorName,recoverMissingSpace:true});
  const firstReport=await capturePlatform(args(first));
  assert.equal(firstReport.workspace.spaceName,`${anchorName}-智擎版`);
  await saveBinding(second,{id:19,name:'第二个户的历史工作区'});
  const secondReport=await capturePlatform(args(second));
  assert.equal(secondReport.workspace.spaceName,`${anchorName}-智擎版（${second.accountId}）`);
  assert.notEqual(firstReport.workspace.spaceId,secondReport.workspace.spaceId);
  assert.equal((await capturePlatform({...args(second),anchor:'主播已改名'})).workspace.spaceId,secondReport.workspace.spaceId);
  assert.equal((await capturePlatform(args(first))).workspace.spaceId,firstReport.workspace.spaceId);
  assert.equal(f.events().filter(([kind])=>kind==='create').length,2);
});

test('旧版推荐的展示名已由用户应用时，凭原编号及唯一匹配户号的页面复用',async t=>{
  const f=fixture(t), changed={...previous,name:'旧主播 · 智擎版'};
  await saveBinding(first,previous);
  f.write('spaces',[changed]);
  const result=await capturePlatform({...first,...options,anchor:'新主播'});
  assert.equal(result.workspace.spaceId,previous.id);
  assert.equal(result.workspace.spaceName,changed.name);
  assert.equal(result.workspace.requestedName,'新主播-智擎版');
  assert.deepEqual(f.events().filter(([kind])=>kind==='create'),[]);
});

test('智擎新建验证后读取失败，重试沿用已确认的编号',async t=>{
  const f=fixture(t), anchor='离线主播';
  const args={...first,...options,anchor,recoverMissingSpace:true};
  await saveBinding(first,previous);
  f.write('settings',{failRead:true});
  await assert.rejects(capturePlatform(args),/模拟读取失败/u);
  const verified=await binding(first);
  assert.equal(verified.spaceName,`${anchor}-智擎版`);
  assert.notEqual(verified.spaceId,previous.id);
  f.write('settings',{});
  assert.equal((await capturePlatform(args)).workspace.spaceId,verified.spaceId);
  assert.equal(f.events().filter(([kind])=>kind==='create').length,1);
});

test('智擎空间建成但编号未核实时，重试保留旧记录且暂停冒领或创建第二个空间',async t=>{
  const f=fixture(t), args={...first,...options,anchor:'回执待核',recoverMissingSpace:true};
  await saveBinding(first,previous);
  f.write('settings',{failAfterCreate:true});
  await assert.rejects(capturePlatform(args),/回执丢失/u);
  f.write('settings',{});
  await assert.rejects(capturePlatform(args),{code:'EGO_SPACE_REBIND_REQUIRED'});
  assert.equal((await binding(first)).spaceId,previous.id);
  assert.equal(f.events().filter(([kind])=>['create','open','navigate'].includes(kind)).length,1);
  f.write('spaces',[]);
  assert.equal((await capturePlatform(args)).workspace.spaceName,'回执待核-智擎版');
});

test('重建的复核阶段原编号重新出现时，不导航或登记新空间',async t=>{
  const f=fixture(t), anchor='原编号待核';
  await saveBinding(first,previous);
  const created={...previous,id:80,name:`${anchor}-智擎版`};
  f.write('settings',{snapshots:[[],[],[created,{...previous,name:'旧工作区以其他名称出现'}]]});
  await assert.rejects(capturePlatform({...first,...options,anchor,recoverMissingSpace:true}),{code:'EGO_SPACE_REBIND_REQUIRED'});
  assert.equal((await binding(first)).spaceId,previous.id);
  assert.equal(f.events().some(([kind])=>kind==='navigate'),false);
});
