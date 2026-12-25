import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import tls from 'node:tls';
import {fileURLToPath} from 'node:url';

// Pipe names can be enumerated on Windows. Authenticate both peers before
// delivering any page data or permission, even if another server takes the name.
const options = {minVersion:'TLSv1.2', maxVersion:'TLSv1.2', ciphers:'PSK-AES128-GCM-SHA256'};
function key(channel) {
  if (!/^[a-f0-9]{64}$/u.test(channel?.secret) || typeof channel.path !== 'string' || !channel.path) {
    throw new Error('本机浏览器通信凭证无效。');
  }
  return Buffer.from(channel.secret,'hex');
}
export function localChannel() {
  let directory = null;
  if (process.platform !== 'win32') {
    const temporaryRoot = resolve(tmpdir());
    // macOS 的套接字路径需为结尾的空字符预留一字节。
    const fits = Buffer.byteLength(join(temporaryRoot, 'ao-XXXXXX', 'ipc')) <= 103;
    directory = mkdtempSync(join(fits ? temporaryRoot : '/tmp', 'ao-'));
  }
  const path = directory ? join(directory,'ipc') : '\\\\.\\pipe\\ai-ocean-' + randomUUID();
  return {channel:{path, secret:randomBytes(32).toString('hex')},
    close() { if (directory) rmSync(directory,{recursive:true,force:true}); }};
}
export function secureServer(channel, connected) {
  const psk = key(channel);
  return tls.createServer({...options, handshakeTimeout:5000,
    pskCallback:(_, identity) => identity === 'worker' ? psk : null}, connected);
}
export function secureConnection(channel) {
  const psk = key(channel);
  // The only enabled cipher authenticates with a random shared key, no X.509.
  return tls.connect({...options, path:channel.path, rejectUnauthorized:false,
    pskCallback:() => ({identity:'worker',psk})});
}

let environment;
export function bindWorker(value) {
  if (value && environment) throw new Error('本机浏览器已启动。');
  environment = value;
}
export function localWorker() {
  if (!environment) throw new Error('本机专用浏览器未启动，请重新打开软件。');
  const worker = fileURLToPath(new URL('../../deploy/ubuntu-center/browser/worker.mjs',import.meta.url));
  return {args:[worker,'nodejs'],env:{...process.env,...environment}};
}
