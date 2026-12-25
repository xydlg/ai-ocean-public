import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {after} from 'node:test';
import {pathToFileURL} from 'node:url';
import {releaseBuild} from '../src/orgalpha/version.mjs';
import {testOutput} from './test-output.mjs';

export const project = resolve(import.meta.dirname, '..');
const results = join(testOutput, 'release/windows');
mkdirSync(results, {recursive: true, mode: 0o700});
export const root = realpathSync(mkdtempSync(join(results, '包验收-')));
after(() => rmSync(root, {recursive: true, force: true, maxRetries: 4}));
const zip = join(root, 'windows.zip');
export const app = process.env.ORGALPHA_WINDOWS_APP ? realpathSync(process.env.ORGALPHA_WINDOWS_APP) :
  join(root, `企业甲投放工作台 ${releaseBuild}/app`);
if (!process.env.ORGALPHA_WINDOWS_APP) {
  execFileSync('python3', ['tools/windows.py', '--output', zip], {cwd: project, timeout: 180000});
  execFileSync('python3', ['-m', 'zipfile', '-e', zip, root], {cwd: project});
}
export const load = path => import(pathToFileURL(join(app, path)));
