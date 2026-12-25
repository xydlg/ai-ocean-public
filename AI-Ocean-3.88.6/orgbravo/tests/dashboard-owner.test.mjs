import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {acquireDashboardOwner} from '../src/dashboard/dashboard-owner.mjs';

const busy='该数据目录已有看板进程运行';
const ownerFile='dashboard-owner.sqlite3';
const offline={port:0,worker:false,includeHistory:false,reportClients:{},platform:{},ledger:{},ai:{close(){}}};
const ownerModule=new URL('../src/dashboard/dashboard-owner.mjs',import.meta.url).href;
const serverModule=new URL('../src/dashboard/server.mjs',import.meta.url).href;
const lockEntry=`
  const {acquireDashboardOwner}=await import(${JSON.stringify(ownerModule)});
  const close=acquireDashboardOwner(directory);
  const result={locked:true};
`;
const serverEntry=`
  const {serve}=await import(${JSON.stringify(serverModule)});
  const {close,url}=await serve({directory,port:0,worker:false,includeHistory:false,
    reportClients:{},platform:{},ledger:{},ai:{close(){}}});
  const result={url};
`;

function childScript(entry) {
  return `
  try {
    const directory=process.argv[1];
    ${entry}
    process.once('message',async()=>{await close();process.disconnect();});
    process.send(result);
  } catch (error) {
    process.send({error:error.message},()=>{process.exitCode=1;process.disconnect();});
  }
  `;
}

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'ocean-dashboard-owner-'));
  const children=[];
  function start(directory,entry) {
    const child=spawn(process.execPath,['--input-type=module','--eval',childScript(entry),directory],
      {stdio:['ignore','ignore','inherit','ipc']});
    const exited=once(child,'exit');
    const started=Promise.race([
      once(child,'message').then(([result])=>result),
      exited.then(([code,signal])=>{throw new Error(`看板子进程在报告启动结果前退出 (${code ?? signal})`);}),
    ]);
    const service={child,exited,started};
    children.push(service);
    return service;
  }
  t.after(async()=>{
    for (const {child} of children) {
      if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    }
    await Promise.allSettled(children.map(({exited})=>exited));
    rmSync(root,{recursive:true,force:true});
  });
  return {root,start};
}

test('目录别名共享所有权，业务库仍可写入，重复释放不会影响接任者',t=>{
  const {root}=fixture(t);
  const directory=join(root,'dashboard'),alias=join(root,'alias');
  const release=acquireDashboardOwner(directory);
  try {
    symlinkSync('dashboard',alias,'dir');
    assert.equal(statSync(directory).mode & 0o777,0o700);
    assert.equal(statSync(join(directory,ownerFile)).mode & 0o777,0o600);
    assert.throws(()=>acquireDashboardOwner(relative(process.cwd(),alias)),{message:busy});
    const business=new DatabaseSync(join(directory,'business.sqlite3'));
    try {
      business.exec('BEGIN IMMEDIATE; CREATE TABLE fixture (id INTEGER); COMMIT');
    } finally {business.close();}
  } finally {release();}

  const next=acquireDashboardOwner(alias);
  try {
    release();
    assert.throws(()=>acquireDashboardOwner(directory),{message:busy});
  } finally {next();}
});

test('进程锁要求私有数据目录和独立普通文件',t=>{
  const {root}=fixture(t);
  const directory=join(root,'dashboard');
  mkdirSync(directory,{mode:0o700});
  chmodSync(directory,0o750);
  assert.throws(()=>acquireDashboardOwner(directory),/仅当前用户可访问/u);
  assert.deepEqual(readdirSync(directory),[]);

  chmodSync(directory,0o700);
  const target=join(root,'other.sqlite3');
  writeFileSync(target,'fixture',{mode:0o600});
  symlinkSync(target,join(directory,ownerFile));
  assert.throws(()=>acquireDashboardOwner(directory),/进程锁.*普通文件/u);
  assert.equal(readFileSync(target,'utf8'),'fixture');
});

test('重复获取失败后仍挡住其他进程，持有者被强制终止后目录可再次获取',{timeout:10_000},async t=>{
  const {root,start}=fixture(t);
  const directory=join(root,'dashboard'),alias=join(root,'alias');
  const release=acquireDashboardOwner(directory);
  try {
    symlinkSync('dashboard',alias,'dir');
    assert.throws(()=>acquireDashboardOwner(directory),{message:busy});
    const blocked=start(alias,lockEntry);
    assert.deepEqual(await blocked.started,{error:busy});
    assert.deepEqual(await blocked.exited,[1,null]);
  } finally {release();}

  const holder=start(alias,lockEntry);
  assert.deepEqual(await holder.started,{locked:true});
  assert.throws(()=>acquireDashboardOwner(directory),{message:busy});
  const separate=acquireDashboardOwner(join(root,'separate'));
  separate();
  holder.child.kill('SIGKILL');
  assert.deepEqual(await holder.exited,[null,'SIGKILL']);
  acquireDashboardOwner(directory)();
});

test('跨进程竞争失败时 serve 尚未打开共享设置和公司库',{timeout:10_000},async t=>{
  const {root,start}=fixture(t);
  const directory=join(root,'dashboard'),alias=join(root,'alias');
  const release=acquireDashboardOwner(directory);
  try {
    symlinkSync('dashboard',alias,'dir');
    const contender=start(alias,serverEntry);
    assert.deepEqual(await contender.started,{error:busy});
    assert.deepEqual(await contender.exited,[1,null]);
    const entries=readdirSync(directory).filter(name=>name!==ownerFile+'-journal');
    assert.deepEqual(entries,[ownerFile]);
  } finally {release();}
});

test('不同端口启动时同目录仅一方就绪，独立目录并行，进程崩溃后可重启',{timeout:10_000},async t=>{
  const {root,start}=fixture(t);
  const directory=join(root,'dashboard');

  // Each successful listener gets its own ephemeral port from the OS.
  const contenders=[start(directory,serverEntry),start(relative(process.cwd(),directory),serverEntry)];
  const results=await Promise.all(contenders.map(service=>service.started));
  assert.equal(results.filter(result=>result.url).length,1,JSON.stringify(results));
  const winner=results.findIndex(result=>result.url);
  const loser=1-winner;
  assert.deepEqual(results[loser],{error:busy});
  assert.deepEqual(await contenders[loser].exited,[1,null]);

  const separate=await start(join(root,'separate'),serverEntry).started;
  assert.ok(separate.url,separate.error);
  assert.notEqual(new URL(separate.url).port,new URL(results[winner].url).port);

  const incumbent=contenders[winner];
  incumbent.child.kill('SIGKILL');
  assert.deepEqual(await incumbent.exited,[null,'SIGKILL']);
  const restarted=start(directory,serverEntry);
  const ready=await restarted.started;
  assert.ok(ready.url,ready.error);
  restarted.child.send('close');
  assert.deepEqual(await restarted.exited,[0,null]);
  acquireDashboardOwner(directory)();
});

test('初始化失败后归还所有权，正常关闭直到存储清理结束才归还',{timeout:10_000},async t=>{
  const {root}=fixture(t);
  const {serve}=await import(serverModule);
  const directory=join(root,'dashboard');
  const failure=new Error('模拟模型配置初始化失败');
  await assert.rejects(serve({...offline,directory,ai:{close(){},cachedModels(){
    assert.throws(()=>acquireDashboardOwner(directory),{message:busy});
    throw failure;
  }}}),error=>error===failure);

  const cleaning=Promise.withResolvers(),finish=Promise.withResolvers();
  const app=await serve({...offline,directory,ai:{close(){cleaning.resolve();return finish.promise;}}});
  const closed=app.close();
  try {
    await Promise.race([cleaning.promise,closed.then(()=>assert.fail('清理未调用存储关闭步骤'))]);
    assert.throws(()=>acquireDashboardOwner(directory),{message:busy});
  } finally {
    finish.resolve();
    await closed;
  }
  acquireDashboardOwner(directory)();
});
