import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import test from 'node:test';
import {checkCode, confirmPage, decodePage} from '../discovery/official.mjs';

const id = '9123456789012345';
const first = {tenant:'orgalpha', version:'a'.repeat(64), generatedAtMs:1000, expiresAtMs:5000, total:333, page:1, pageSize:100};
const part = {...first, page:4, accounts:[{advertiserId:id}]};

test('授权页必须同企业、同版、同时间、同页且仍包含原户', () => {
  confirmPage(first, part, 4, id, 1000);
  for (const patch of [{version:'b'.repeat(64)}, {tenant:'orgbravo'}, {generatedAtMs:999},
    {expiresAtMs:5001}, {total:334}, {page:3}, {pageSize:50}, {accounts:[]}]) {
    assert.throws(() => confirmPage(first,{...part,...patch},4,id,1200), e => ['changed','revoked'].includes(e.reply.reason));
  }
  for (const at of [999, 5000]) assert.throws(() => confirmPage(first,part,4,id,at), e => e.reply.reason==='changed');
});

test('只隔离已识别的临时错误，保留来源分类、数字码和平台冷却下限', () => {
  for (const [code, reason] of [[500,'temporary'],[502,'temporary'],[503,'temporary'],[504,'timeout'],
    [403,'revoked'],[404,'unavailable'],[429,'limited']]) {
    assert.throws(() => checkCode(code,200,{'retry-after':'600'}), e => e.reply.category==='http' &&
      e.reply.code===code && e.reply.reason===reason && (reason!=='temporary' || e.reply.retrySeconds===600));
  }
  for (const [code,reason] of [[50000,'temporary'],[51010,'temporary'],[40102,'revoked'],[40119,'revoked'],
    [40130,'limited'],[503,'unavailable'],[55555,'unavailable']]) {
    const data = Buffer.from(JSON.stringify({code, message:id}));
    assert.throws(() => decodePage(data,{},id,1), e => e.reply.category==='business' && e.reply.code===code &&
      e.reply.reason===reason && !JSON.stringify(e.reply).includes(id));
  }
});

test('未监控户失败的目录隔离、退避和拒绝条件', () => {
  const child = spawnSync('/usr/bin/python3', ['-IB',join(import.meta.dirname,'v385-discovery-worker.py')], {encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
});
