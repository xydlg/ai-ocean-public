import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function publishReport(path, content, directoryMode) {
  await mkdir(dirname(path), { recursive: true, mode: directoryMode });
  await publishPrivateFile(path, content);
}

export async function publishPrivateFile(path, content, beforePublish) {
  const staging = await mkdtemp(join(dirname(path), '.ocean-file-'));
  try {
    const temporary = join(staging, 'content');
    await writeFile(temporary, content, { mode: 0o600 });
    beforePublish?.();
    await rename(temporary, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
