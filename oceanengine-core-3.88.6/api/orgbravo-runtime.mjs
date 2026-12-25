import {createHash} from 'node:crypto';
import {readFile, realpath} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join} from 'node:path';
import registry from '../config/orgbravo-runtime.json' with {type: 'json'};
import {requireApplication} from './applications.mjs';

const modules = ['ocean', 'ocean-data', 'ocean-detail', 'operations-evidence', 'server-config',
  'ocean-transport', 'ocean-throttle', 'writer', 'spi-protocol'];

export async function loadRuntime(source = process.env.OE_AI_SOURCE ?? fileURLToPath(new URL('../orgbravo-runtime/', import.meta.url)),
  {deployed = false} = {}) {
  const root = await realpath(source);
  for (const [name, expected] of Object.entries(registry)) {
    const file = join(root, name);
    const valid = typeof expected === 'string' ? [expected] : deployed ? [expected.center] : [expected.source, expected.center];
    if (await realpath(file) !== file ||
        !valid.includes(createHash('sha256').update(await readFile(file)).digest('hex'))) {
      throw new Error('企业乙运行模块与审定版本不一致');
    }
  }
  const code = await Promise.all(modules.map(name => import(pathToFileURL(join(root, 'src/orgbravo', name + '.mjs')))));
  const runtime = Object.assign({}, ...code);
  requireApplication('orgbravo', runtime.orgbravoAppId);
  return Object.freeze(runtime);
}
