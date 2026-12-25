import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {runBrowserModule} from '../src/dashboard/platform.mjs';

test('浏览器 stdin 模块调用保留 API 范围、参数及失败回执', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'browser-module-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
    rmSync(directory, {recursive: true, force: true});
  });
  symlinkSync(process.execPath, join(directory, 'node'));
  writeFileSync(join(directory, 'ego-browser'), `#!/usr/bin/env node
    const assert = require('node:assert/strict');
    const {readFileSync} = require('node:fs');
    assert.deepEqual(process.argv.slice(2), ['nodejs']);
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    new AsyncFunction('listTaskSpaces', 'taskSpace', 'claimTaskSpace', 'takeOverTaskSpace', readFileSync(0, 'utf8'))(
      () => [{id: 8}], () => {}, () => {}, () => {}
    ).catch(error => {console.error(error); process.exitCode = 1;});`, {mode: 0o700});
  const modulePath = join(directory, '模块 fixture.mjs');
  writeFileSync(modulePath, `export async function capture(api, scope, id) {
    return {api: Object.keys(api), scope, id, spaces: await api.listTaskSpaces()};
  }
  export function unavailable() {throw Object.assign(new Error('模拟回执'), {code: 'EGO_FIXTURE'});}`);
  process.env.PATH = directory;

  const url = pathToFileURL(modulePath).href;
  const scope = {title: '带引号"\n和反斜线\\的主播'};
  const id = '00012345678901234567';
  const common = ['listTaskSpaces', 'taskSpace'];
  const options = {label: '测试', timeout: 2000, maxBuffer: 1024};
  for (const api of [undefined, ['listTaskSpaces'], [...common, 'claimTaskSpace', 'takeOverTaskSpace']]) {
    assert.deepEqual(await runBrowserModule(url,'capture',[scope,id],undefined,{...options, api}),
      {api: api ?? common, scope, id, spaces: [{id: 8}]});
  }
  await assert.rejects(runBrowserModule(url,'unavailable',[],undefined,{...options, spaceId: 8}),
    {code: 'EGO_FIXTURE', message: '模拟回执', spaceId: 8});
});
