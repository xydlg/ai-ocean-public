import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {serve} from '../src/dashboard/server.mjs';

test('端口由旧进程占用时，新版在打开工作区和执行恢复前退出',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ai-ocean-port-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const occupied=createServer();
  await new Promise((resolve,reject)=>{
    occupied.once('error',reject);
    occupied.listen(0,'127.0.0.1',resolve);
  });
  t.after(()=>new Promise(resolve=>occupied.close(resolve)));
  await assert.rejects(serve({port:occupied.address().port,directory,ai:{},reportClients:{},
    worker:false,includeHistory:false}),{code:'EADDRINUSE'});
  assert.deepEqual(await readdir(directory),[]);
});
