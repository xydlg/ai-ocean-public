import {spawnSync} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const egoPageOptions = {
  'space-id': {type:'string'},
  page: {type:'string'},
  account: {type:'string'},
};

// Ego Lite has its own working directory. Keep the module URL and input as data.
export function egoModuleScript(url, name, request) {
  return `const worker = await import(${JSON.stringify(url)});\n` +
    `const result = await worker[${JSON.stringify(name)}]({listTaskSpaces, taskSpace}, ${JSON.stringify(request)});\n`;
}

export function runEgoScript(input, options) {
  const child = spawnSync('ego-browser', ['nodejs'], {input, encoding:'utf8', ...options});
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}

export async function controlledEgoTask(api, spaceId, errorMessage) {
  const entry = (await api.listTaskSpaces()).find(space => space.id === spaceId);
  if (entry?.ownership !== 'agent') throw new Error(errorMessage);
  return api.taskSpace(spaceId);
}

export async function runEgoMain(meta, main) {
  const entry = process.argv[1];
  if (meta.main ?? (entry && existsSync(entry) && pathToFileURL(realpathSync(entry)).href === meta.url)) {
    try { await main(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
