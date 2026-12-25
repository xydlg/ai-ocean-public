import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { requireApplication } from '../api/applications.mjs';
import { isMain, serve } from './callback.mjs';

export function credentialMode(path, info) {
  if (!(info.mode & 0o077)) return [0, process.getuid()].includes(info.uid);
  // systemd can represent the service user's read ACL with a 0440 mask.
  return info.uid === 0 && (info.mode & 0o7777) === 0o440 &&
    /^\/run\/credentials\/[^/]+\.service\/secret$/.test(path);
}

async function readSecret(directory) {
  if (!isAbsolute(directory || '')) throw new Error();
  const path = join(directory, 'secret');
  if (await realpath(path) !== path) throw new Error();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !credentialMode(path, info) || !info.size || info.size > 4096)
      throw new Error();
    const bytes = Buffer.alloc(info.size + 1);
    const {bytesRead} = await file.read(bytes);
    if (bytesRead !== info.size) throw new Error();
    const secret = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
      .decode(bytes.subarray(0, bytesRead)).replace(/[\r\n]+$/, '');
    if (!secret || /[\s\p{C}]/u.test(secret)) throw new Error();
    return secret;
  } finally {
    await file.close();
  }
}

export async function profile(tenant, id) {
  const appId = requireApplication(tenant, id);
  const { createHandler, port, independentPort } = await import('./' + tenant + '.mjs');
  return { handler: options => createHandler({ appId, ...options }), port, independentPort };
}

if (isMain(import.meta)) {
  try {
    const tenant = process.argv[2];
    if (process.argv.length !== 3 || process.env.OE_TENANT !== tenant) throw new Error();
    const { handler, independentPort } = await profile(tenant, process.env.OE_APP_ID);
    const secret = await readSecret(process.env.CREDENTIALS_DIRECTORY);
    await serve(handler, independentPort, secret);
  } catch {
    console.error('OAuth callback startup failed. Check tenant, credential, directory and port.');
    process.exitCode = 1;
  }
}
