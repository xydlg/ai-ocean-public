import {randomUUID} from 'node:crypto';
import {rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {readCollection} from './src/orgalpha/account-scope.mjs';

export async function publishScope(credentials, directory) {
  const generatedAtMs = Date.now();
  const {collectionAccountIds} = await readCollection(credentials);
  const orgalpha = Object.fromEntries(collectionAccountIds.map(id => [id, [[null, null]]]));
  const snapshot = JSON.stringify({version: 1, generatedAtMs, accounts: {orgalpha, orgbravo: {}}});
  const temporary = join(directory, '.scope-' + randomUUID());
  try {
    await writeFile(temporary, snapshot, {mode: 0o600, flag: 'wx', flush: true});
    await rename(temporary, join(directory, 'accounts.json'));
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

if (import.meta.main) {
  try {
    if (process.env.RUNTIME_DIRECTORY !== '/run/oe-scope-orgalpha') throw new Error();
    await publishScope(process.env.CREDENTIALS_DIRECTORY, process.env.RUNTIME_DIRECTORY);
  } catch {
    console.error('企业甲采集名单发布失败');
    process.exitCode = 1;
  }
}
