import {execFile} from 'node:child_process';
import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {isIP} from 'node:net';
import {isMarketingNumericId} from '../marketing/identifiers.mjs';
import {privateDirectory} from '../runtime/private-db.mjs';

// The dedicated key on the server runs a forced command. Never fall back to a user's SSH agent or identity.
export async function callClosedAdRelay(directory, scope, relay, message, signal) {
  if (!isIP(relay?.host) || !/^[a-z_][a-z0-9_-]{0,30}$/u.test(relay.user ?? '') ||
      !isMarketingNumericId(relay.appId) || !['orgbravo', 'orgalpha'].includes(scope.company) ||
      !isMarketingNumericId(scope.accountId) || scope.edition !== 'marketing') throw new Error('invalid relay scope');
  let dir = directory;
  for (const part of ['', 'closed-ad-relays', scope.company + '-' + scope.accountId]) {
    dir = join(dir, part);
    if (!privateDirectory(dir)) throw new Error('missing relay identity directory');
  }
  const key = join(dir, 'identity'), hosts = join(dir, 'known_hosts');
  for (const path of [key, hosts]) {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077)) {
      throw new Error('invalid relay identity files');
    }
  }
  const input = JSON.stringify(message) + '\n';
  if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw new Error('relay request too large');
  const argv = ['-T', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'UserKnownHostsFile=' + hosts, '-o', 'ConnectTimeout=4', '-o', 'ClearAllForwardings=yes',
    '-i', key, relay.user + '@' + relay.host, 'closed-ad-relay'];
  const output = await new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/ssh', argv, {signal, timeout: 45_000, maxBuffer: 6 * 1024 * 1024,
      env: {PATH: '/usr/bin:/bin', LANG: 'C'}}, (error, stdout) => {
      if (error) reject(new Error('relay unavailable')); else resolve(stdout);
    });
    child.stdin.on('error', () => { /* execFile reports the subprocess result. */ });
    child.stdin.end(input);
  });
  const reply = JSON.parse(output);
  if (reply?.ok !== true) throw new Error('relay request refused');
  return reply;
}
