import assert from 'node:assert/strict';
import test from 'node:test';
import { takeOnce } from '../scripts/take-once.mjs';

const accountId = '9000000000000010';
const argv = ['--account',accountId,'--name','测试主播','--timezone','Asia/Taipei','--space','32','--output-dir','/tmp/report'];
const result = {reportPath:'/tmp/report/result.md',collectStartAt:'2025-06-26T13:39:04.420Z'};
const receipt = {result,spaceId:32,pageLabel:'p1'};

function dryRun(args = argv) {
  const steps = [];
  const output = takeOnce(args, script => {
    steps.push(script);
    return steps.length === 1 ? receipt : {finished:true};
  });
  return {steps,output};
}

test('完成取数后单独交回结果页，再一次性输出报告位置和时间', () => {
  const {steps,output} = dryRun();
  assert.equal(steps.length,2);
  assert.match(steps[1], /await task\.finish\(\{keep:\["p1"\]\}\)/u);
  assert.deepEqual([output.spaceId,output.reportPath,output.collectStartAt],[32,result.reportPath,result.collectStartAt]);
  assert.ok(Date.parse(output.commandDoneAt) >= Date.parse(output.launchAt));
});

test('参数先校验，取数被中止则保持当前空间', () => {
  let calls = 0;
  const stopped = () => { calls++; throw Error('Control of this task space is with the user'); };
  assert.throws(() => takeOnce([...argv.slice(0,-1),'relative'],stopped), /绝对路径/u);
  assert.equal(calls,0);
  assert.throws(() => takeOnce(argv,stopped), /Control of this task space/u);
  assert.equal(calls,1);
});

test('结束时失去控制，报告地址与平台错误同时返回', () => {
  let calls = 0;
  assert.throws(() => takeOnce(argv,() => {
    if (++calls === 1) return receipt;
    throw Error('user takeover');
  }), error => error.message.includes(result.reportPath) && error.message.includes('user takeover'));
});

const collectorUrl = new URL('../scripts/collect-and-report.mjs',import.meta.url).href;
const mockModule = 'data:text/javascript,' + encodeURIComponent('export async function collectAndReport(p,c){return {label:p.label,...c}}');

async function runFirst(args, spaces, urls) {
  const events = [], packets = [];
  const page = {label:'p1'};
  const task = {
    spaceId:32,
    page(label) { assert.equal(label,'p1'); return page; },
    async tabs() { return urls.map(url => ({url,page})); },
    async adopt(tab) { events.push('adopt'); return tab; }
  };
  const names = ['listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace','console'];
  const users = [async()=>spaces, async()=>{events.push('new/agent');return task;},
    async()=>{events.push('claim');return task;}, async()=>{events.push('takeover');return task;},
    {log(line){packets.push(JSON.parse(line.slice('OCEAN_03E_RECEIPT '.length)));}}];
  const [script] = dryRun(args).steps;
  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
  await new AsyncFunction(...names,script.replace(JSON.stringify(collectorUrl),JSON.stringify(mockModule)))(...users);
  return {events,result:packets[0].result};
}

const listUrl = 'https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=' + accountId;

test('只有显式启用五维四率模式才将配置传给旧版采集器', async () => {
  assert.equal('includeFunnel' in (await runFirst(argv,[],[])).result,false);
  assert.equal((await runFirst([...argv,'--funnel'],[],[])).result.includeFunnel,true);
});

test('重用本户标签，文本输入作为 JSON 值传送', async () => {
  const hostileName = '"};throw new Error("意外代码");\/\/\n测试';
  const args = argv.map(x => x === '测试主播' ? hostileName : x);
  const {events,result} = await runFirst(args,[{id:32,ownership:'user'}],[listUrl.replace(accountId,'123'),listUrl]);
  assert.deepEqual(events,['claim','adopt']);
  assert.equal(result.accountName,hostileName);
  assert.equal(result.accountId,accountId);
});

test('用户已接管时须显式继续，账号标签不唯一时停止', async () => {
  await assert.rejects(runFirst(argv,[{id:32,ownership:'agentDelegatedToUser'}],[listUrl]), /控制权在用户/u);
  const {events} = await runFirst([...argv,'--resume'],[{id:32,ownership:'agentDelegatedToUser'}],[listUrl]);
  assert.deepEqual(events,['takeover','adopt']);
  await assert.rejects(runFirst(argv,[{id:32,ownership:'agent'}],[listUrl,listUrl]), /唯一/u);
  await assert.rejects(runFirst(argv,[{id:32,ownership:'agent'}],[listUrl.replace(accountId,'123')]), /唯一/u);
  assert.deepEqual((await runFirst(argv,[],[])).events,['new/agent']);
});
