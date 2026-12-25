import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const outputs = resolve(process.env.G05_WINDOWS_OUTPUTS ?? join(root, '../outputs'));
const original = join(outputs, 'control388/pack/release/AI投放-3.88.0-四个客户端');
const previous = join(outputs, 'pressure3885/clients/release/AI投放-3.88.5-四个客户端');
const native = process.platform === 'win32';
const mode = native ? [] : ['--compat', process.execPath];

function run(company, args) {
  const result = spawnSync(native ? 'python' : 'python3', ['-X', 'utf8', '-B', join(root, 'tools/windows_acceptance.py'),
    '--company', company, '--original', original, '--previous', previous, ...args],
  {encoding: 'utf8', timeout: 600000, windowsHide: true});
  if (result.error) throw result.error;
  return result;
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 原始 Windows 3.88.0 升级至 3.88.5，独立进程中断、历史回读、回退及再启动', () => {
    const {status, stdout, stderr} = run(company, [...mode, '--baseline-only']);
    assert.equal(status, 0, stdout + stderr);
    assert.match(stdout, /old process conflict, profile and SQLite history 3\.88\.0 → 3\.88\.5/u);
    assert.match(stdout, /interrupted and released workbench and login ports 3\.88\.0/u);
    assert.match(stdout, /interrupted and released workbench and login ports 3\.88\.5/u);
    assert.match(stdout, /rollback and restart preserved latest history and device 3\.88\.0 → 3\.88\.5/u);
    assert.match(stdout, native ? /Windows x64 NATIVE PASS/u : /COMPATIBILITY PASS · 未执行 Windows x64 原生验收/u);
    if (!native) assert.doesNotMatch(stdout, /NATIVE PASS/u);
  });
}

test('摘要错误或把原始旧包当作新包，都必须在启动前被拒绝', () => {
  const archive = join(previous, '企业乙投放工作台-3.88.5-Windows-x64.zip');
  const sha = createHash('sha256').update(readFileSync(archive)).digest('hex');
  for (const [digest, reason] of [['0'.repeat(64), /Windows ZIP 摘要不符/u], [sha, /归档路径或权限错误/u]]) {
    const {status, stdout, stderr} = run('orgbravo', [...mode, '--candidate', archive, '--sha256', digest]);
    assert.notEqual(status, 0);
    assert.match(stderr, reason);
    assert.doesNotMatch(stdout, /runtime|PASS/u);
  }
});

test('非 Windows 系统不能产生 Windows x64 原生验收记录，Windows 不允许降级到兼容模式', () => {
  const args = native ? ['--compat', process.execPath] : [];
  const {status, stdout, stderr} = run('orgalpha', ['--baseline-only', ...args]);
  assert.notEqual(status, 0);
  assert.match(stderr, native ? /Windows 必须使用原生验收/u : /原生验收必须使用 Windows x64/u);
  assert.doesNotMatch(stdout, /PASS/u);
});
