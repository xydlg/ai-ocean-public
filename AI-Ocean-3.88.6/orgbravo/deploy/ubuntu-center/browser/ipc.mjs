import {lstatSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';

export const offline = process.env.AI_OCEAN_BROWSER_OFFLINE === '1';
export const home = process.env.AI_OCEAN_BROWSER_DIR || '/var/lib/ai-ocean-center/browser';
export const standalone = process.env.AI_OCEAN_STANDALONE === '1';
export const channel = standalone ? JSON.parse(process.env.AI_OCEAN_BROWSER_CHANNEL || 'null') : null;
export const socketPath = standalone ? channel?.path : join(home, 'worker.sock');
export const problem = (code, message) => Object.assign(new Error(message), {code});

export function checkEnvironment() {
  if (standalone) {
    if (!socketPath || !isAbsolute(process.env.AI_OCEAN_BROWSER_DIR || '') ||
        !['0','1',undefined].includes(process.env.AI_OCEAN_BROWSER_OFFLINE) ||
        (!offline && !['win32','darwin'].includes(process.platform))) throw new Error('本机专用浏览器配置无效。');
    return;
  }
  if (!['0','1',undefined].includes(process.env.AI_OCEAN_BROWSER_OFFLINE) || !isAbsolute(home) || Buffer.byteLength(socketPath) > 100 || process.getuid?.() === undefined ||
      (!offline && (process.platform !== 'linux' || process.getuid() === 0)) ||
      (offline && !process.env.AI_OCEAN_BROWSER_DIR)) {
    throw new Error('需要 Linux 专用非 root 身份和绝对路径。离线测试须指定独立的短目录。');
  }
}

export function privateSocket({optional = false} = {}) {
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
    throw new Error('浏览器目录必须由当前用户独占。');
  }
  const sock = lstatSync(socketPath, {throwIfNoEntry: !optional});
  if (sock && (!sock.isSocket() || sock.uid !== process.getuid() || (sock.mode & 0o077))) {
    throw new Error('浏览器套接字归属或权限异常。');
  }
  return Boolean(sock);
}

// One connection per invocation, never reconnected. A killed worker loses all
// its in-flight operations. Frames contain page operations, never Node programs.
const limit = 40 * 1024 * 1024;
export function send(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > limit || socket.writableLength > limit) throw new Error('浏览器通信超出容量。');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  socket.write(header);
  socket.write(body);
}

export function receive(socket, onPacket) {
  let frame = Buffer.alloc(4), offset = 0, header = true;
  socket.on('data', chunk => {
    try {
      while (chunk.length) {
        const n = chunk.copy(frame, offset);
        offset += n;
        chunk = chunk.subarray(n);
        if (offset !== frame.length) continue;
        offset = 0;
        if (header) {
          const length = frame.readUInt32BE();
          if (!length || length > limit) throw new Error('浏览器报文长度无效。');
          frame = Buffer.allocUnsafe(length);
        } else {
          onPacket(JSON.parse(frame.toString('utf8')));
          frame = Buffer.alloc(4);
        }
        header = !header;
      }
    } catch { socket.destroy(); }
  });
}
