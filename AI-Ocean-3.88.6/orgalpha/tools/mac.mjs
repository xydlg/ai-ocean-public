import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
const node = resolve(root, '../../outputs/2.2-dev/node24/bin/node');
const args = process.argv.slice(2).map(arg => arg === '--output' ? '--out' : arg);
const options = args.length >= 2 && !args[0].startsWith('-')
  ? ['--desktop', args[0], '--out', args[1], ...args.slice(2)] : args;
const result = spawnSync(node, [resolve(root, 'scripts/orgalpha-mac-build.mjs'), ...options], {
  stdio: 'inherit', env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8'},
});
if (result.error) console.error('无法运行本地 Node.js 24.24.0，请核对 ' + node);
process.exitCode = result.status ?? 1;
