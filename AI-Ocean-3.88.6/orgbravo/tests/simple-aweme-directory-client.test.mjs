import assert from 'node:assert/strict';
import test from 'node:test';
import {readAwemeDirectory} from '../src/simple/aweme-directory-client.mjs';

const now = Date.parse('2026-12-09T09:00:00Z');
const scopes = Array.from({length: 637}, (_, i) => ({company: i % 2 ? 'orgalpha' : 'orgbravo',
  accountId: (9007199254740993n + BigInt(i)).toString()}));
const read = (subset, request) => readAwemeDirectory(subset, {clock: () => now, signal: new AbortController().signal, request});
const row = account => ({...account, observedAt: now, identities: [{handle: '主播-a', nickname: '抖音名称'}]});
const reply = rows => ({total: rows.length, pending: 0, failed: 0, rows});

test('大目录分批，响应过大后按半批继续，跨企业同号和完整广告户号均保留', async () => {
  const received = [];
  const result = await read(scopes, async batch => {
    assert.ok(batch.length <= 128);
    if (batch.length > 50) throw Object.assign(new Error(), {status: 413});
    received.push(...batch);
    return reply(batch.map(row));
  });
  assert.deepEqual(received, scopes);
  assert.deepEqual(result, reply(scopes.map(row)));
});

test('每批覆盖已核实空户、待查和读取失败，拒绝错户、重复或污染的关系', async () => {
  const ok = {rows: [{...row(scopes[0]), identities: []}], total: 3, failed: 1, pending: 1};
  assert.deepEqual(await read(scopes.slice(0, 3), async () => ok), ok);
  for (const invalid of [
    {...ok, total: 1}, {...ok, pending: -1}, {...ok, rows: [row(scopes[4])]},
    {...ok, rows: [{...row(scopes[0]), company: [scopes[0].company]}]},
    {...ok, rows: [{...row(scopes[0]), identities: [{handle: 'a', nickname: null}, {handle: 'a', nickname: null}]}]},
    {...ok, rows: [{...row(scopes[0]), identities: [{handle: 'a', nickname: 'a\nb'}]}]},
    {...ok, pending: 0, rows: [row(scopes[0]), row(scopes[0])]},
  ]) await assert.rejects(read(scopes.slice(0, 3), async () => invalid), {status: 502});
});
