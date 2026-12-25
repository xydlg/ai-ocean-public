import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {closeSync, openSync, readFileSync, readdirSync, readSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import {app, project, root} from './02-windows-fixture.mjs';
import './02-windows-import.mjs';
import './02-windows-browser.mjs';
import {releaseBuild} from '../src/orgalpha/version.mjs';

test('独立启动器和 Windows 运行时为 AMD64，图标、版本、标识和文件范围正确', () => {
  const binary = readFileSync(join(dirname(app), '企业甲投放工作台.exe'));
  const runtime = Buffer.alloc(4096);
  const fd = openSync(join(app, 'runtime/win-x64/node.exe'), 'r');
  try { assert.equal(readSync(fd, runtime), runtime.length); }
  finally { closeSync(fd); }
  for (const bytes of [binary, runtime]) {
    const pe = bytes.readUInt32LE(60);
    assert.equal(bytes.readUInt32LE(pe), 0x4550);
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664);
    assert.equal(bytes.readUInt16LE(pe + 24), 0x20b);
    assert.ok(bytes.readUInt32LE(pe + 152) > 0);
  }
  for (const label of ['AiOcean.Orgalpha.Workbench', '企业甲投放工作台.exe', '示例甲企业有限公司', releaseBuild]) {
    assert.ok(binary.includes(Buffer.from(label, 'utf16le')));
  }
  assert.ok(binary.includes(Buffer.from(releaseBuild + '\0')));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  assert.ok(binary.includes(png));
  const files = readdirSync(app, {recursive: true});
  assert.equal(files.some(name => /orgbravo|企业乙|server-config|ocean-data|\.command$|\.json$|\.sqlite$|\.pem$/iu.test(name)), false);
  assert.ok(files.some(name => name.endsWith('client-order.mjs')));
  assert.ok(files.some(name => name.endsWith('funnel-columns.mjs')));
});

test('解包后连接真实回环演示中心，验证看板、SQLite、GPT 登录取消、重复启动和 MCP', () => {
  const output = execFileSync(process.execPath,
    [join(project, 'deploy/orgalpha-v2/windows/acceptance.mjs'), app, project],
    {cwd: root, env: {PATH: process.env.PATH, HOME: root, TMPDIR: root}, encoding: 'utf8', timeout: 180000});
  assert.match(output, /authorized rooms [1-9]/u);
  assert.match(output, /MCP tools 17/u);
  assert.match(output, /PASS/u);
});
