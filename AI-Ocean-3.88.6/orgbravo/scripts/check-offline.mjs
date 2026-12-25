// Invoked by the offline runner after the OS sandbox is active.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import dgram from 'node:dgram';
import {once} from 'node:events';
import {closeSync, constants, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {basename, dirname, isAbsolute, join, relative, sep} from 'node:path';
import {promisify} from 'node:util';

const [hostFixture, runtime] = process.argv.slice(2);
assert.ok(hostFixture && runtime && isAbsolute(hostFixture) && isAbsolute(runtime), '需要离线入口生成的两个临时夹具目录');
assert.equal(dirname(hostFixture), dirname(runtime));
const bin = join(dirname(runtime), 'bin');
assert.equal(new Set([hostFixture, runtime, bin]).size, 3);
assert.equal(process.env.PATH, bin, '必须先进入离线入口的专用 PATH');
assert.equal(realpathSync(join(bin, 'ego-browser')), join(realpathSync(bin), 'ego-browser'), '默认 Ego 守卫必须是本次创建的本地文件');

const canonicalRuntime = realpathSync(runtime);
for (const key of ['HOME', 'CODEX_HOME', 'TMPDIR']) {
  const value = process.env[key];
  assert.ok(value && isAbsolute(value), key + ' 必须指向临时目录');
  const sub = relative(canonicalRuntime, realpathSync(value));
  assert.ok(sub !== '..' && !sub.startsWith('..' + sep) && !isAbsolute(sub), key + ' 在测试目录之外');
}
const sensitive = /^(EGO_|OE_|ORGALPHA_|OPENAI_|SSH_AUTH_SOCK$|NODE_OPTIONS$|PYTHONPATH$|(?:ALL|HTTP|HTTPS|FTP)_PROXY$)|(?:^|_)(TOKEN|PASSWORD|SECRET|API_KEY)(?:_|$)/iu;
const inherited = Object.keys(process.env).filter(key => sensitive.test(key));
assert.equal(inherited.length, 0, '测试环境继承了外部配置 ' + inherited.join(', '));
console.log('通过：HOME、CODEX_HOME、TMPDIR、PATH 已隔离，外部令牌、代理和 Ego 覆盖未继承');

const run = promisify(execFile);
const options = {timeout: 10_000, encoding: 'utf8', maxBuffer: 64 * 1024};
const work = mkdtempSync(join(runtime, 'c-'));
const localCli = join(work, 'ego-browser');
const hostCli = join(hostFixture, 'ego-browser');
const hostSecret = join(hostFixture, 'secret');
const hostScript = join(hostFixture, 'args.mjs');
const token = randomUUID();

async function mustDeny(label, action) {
  try {
    await action();
  } catch (error) {
    assert.ok(error.code === 'EACCES' || error.code === 'EPERM', label + ' 需要内核拒绝，实际为 ' + error.code);
    console.log('拒绝：' + label + ' (' + error.code + ')');
    return;
  }
  assert.fail(label + ' 意外获准');
}

async function listen(server, address) {
  const ready = once(server, 'listening');
  server.listen(address);
  await ready;
}

async function close(server) {
  if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function checkDefaultGuard() {
  const child = spawn('ego-browser', ['nodejs'], {stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000});
  const result = once(child, 'close');
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.resume();
  child.stdin.on('error', error => assert.equal(error.code, 'EPIPE'));
  child.stdin.end('/* offline synthetic read */\n');
  const [code, signal] = await result;
  assert.equal(signal, null);
  assert.equal(code, 97);
  assert.doesNotMatch(stdout, /OE_RESULT/u);
  console.log('拒绝：spawn 调用默认 Ego 守卫，退出 97，无 OE_RESULT');
}

async function checkExecutables() {
  writeFileSync(localCli, '#!/usr/bin/env node\nprocess.exit(33);\n', {mode: 0o700});
  await assert.rejects(run(localCli, ['nodejs'], options), {code: 33});
  const localScript = join(work, 'args.mjs');
  writeFileSync(localScript, 'process.exit(33);\n');
  // Exercise the module loader itself. Either copy exits 33 if it executes.
  const importProbe = `import {pathToFileURL} from 'node:url';
    try { await import(pathToFileURL(process.argv[1]).href); }
    catch (error) {
      if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
      console.log(error.code);
    }`;
  const load = script => run(process.execPath, ['--input-type=module', '-e', importProbe, script], options);
  await assert.rejects(load(localScript), {code: 33});
  console.log('通过：临时模拟 CLI 和由 Node import 的临时模块均退出 33');
  await checkDefaultGuard();
  const imported = await load(hostScript);
  assert.match(imported.stdout.trim(), /^(EPERM|EACCES)$/u);
  console.log('拒绝：Node import 宿主模拟模块 (' + imported.stdout.trim() + ')');

  await mustDeny('Node 按绝对路径启动宿主模拟 CLI', () => run(hostCli, ['nodejs'], options));
  await mustDeny('Node 按覆盖后的 PATH 启动宿主模拟 CLI', () =>
    run('ego-browser', ['nodejs'], {...options, env: {...process.env, PATH: hostFixture}}));
  const link = join(work, 'host-cli');
  symlinkSync(hostCli, link);
  await mustDeny('Node 通过临时符号链接启动宿主模拟 CLI', () => run(link, ['nodejs'], options));
}

function readSocket(socket) {
  return new Promise((resolve, reject) => {
    let value = '';
    socket.setEncoding('utf8').setTimeout(5000, () => socket.destroy(new Error('本地套接字超时')));
    socket.on('data', chunk => { value += chunk; });
    socket.on('end', () => resolve(value));
    socket.on('error', reject);
  });
}

const pythonProbe = String.raw`
import errno, http.client, os, socket, subprocess, sys

port, ipc, token, local_cli, host_script = sys.argv[1:]

def deny(label, operation):
    try:
        operation()
    except OSError as error:
        if error.errno not in (errno.EACCES, errno.EPERM):
            raise
        print("拒绝：" + label + " (" + errno.errorcode[error.errno] + ")", flush=True)
        return
    raise AssertionError(label + " 意外获准")

assert subprocess.run([local_cli], timeout=5).returncode == 33
deny("Python 经 EGO_BROWSER_BIN 启动宿主模拟 CLI",
     lambda: subprocess.run([os.environ["EGO_BROWSER_BIN"], "nodejs"], timeout=5))
deny("Python 解释器打开宿主模拟脚本", lambda: open(host_script, "rb").close())

http = http.client.HTTPConnection("127.0.0.1", int(port), timeout=5)
try:
    http.request("GET", "/")
    assert http.getresponse().read().decode() == token
finally:
    http.close()
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(5)
    client.connect(ipc)
    with client.makefile("rb") as stream:
        assert stream.read().decode() == token
print("通过：Python 子进程访问同一回环 HTTP 和临时 Unix 套接字", flush=True)

# Darwin's IP_BOUND_IF/IPV6_BOUND_IF pins every probe to lo0. Even if a
# policy regresses, the test cannot route a packet onto an external interface.
index = socket.if_nametoindex("lo0")
for family, level, bound_if, local, target in [
    (socket.AF_INET, socket.IPPROTO_IP, 25, "127.0.0.1", "192.0.2.1"),
    (socket.AF_INET6, socket.IPPROTO_IPV6, 125, "::1", "2001:db8::1"),
]:
    for address in (local, target):
        with socket.socket(family, socket.SOCK_DGRAM) as probe:
            probe.setsockopt(level, bound_if, index)
            if address == local:
                probe.connect((address, 9))
            else:
                deny("Python 在 lo0 上为 UDP 设置文档地址 " + address, lambda: probe.connect((address, 9)))
    with socket.socket(family, socket.SOCK_STREAM) as tcp:
        tcp.settimeout(2)
        tcp.setsockopt(level, bound_if, index)
        tcp.bind((local, 0))
        deny("Python 从 lo0 向文档地址发起 TCP 连接 " + target, lambda: tcp.connect((target, 9)))
`;

async function checkUdpPeer(family, loopback, target) {
  // UDP connect selects a peer. The probe is bound to loopback and never sends.
  const socket = dgram.createSocket(family);
  try {
    const bound = once(socket, 'listening');
    socket.bind(0, loopback);
    await bound;
    const allowed = once(socket, 'connect');
    socket.connect(9, loopback);
    await allowed;
    socket.disconnect();
    await mustDeny('Node 为回环 UDP 套接字设置文档地址 ' + target, async () => {
      const connected = once(socket, 'connect');
      socket.connect(9, target);
      await connected;
    });
  } finally {
    socket.close();
  }
}

async function checkNetwork() {
  const socketPath = join(work, 's');
  const web = http.createServer((_request, response) => response.end(token));
  const ipc = net.createServer(socket => socket.end(token));
  try {
    await listen(web, {port: 0, host: '127.0.0.1'});
    await listen(ipc, socketPath);
    const port = web.address().port;
    const request = http.get({host: '127.0.0.1', port, agent: false, timeout: 5000});
    request.on('timeout', () => request.destroy(new Error('本地 HTTP 超时')));
    const [response] = await once(request, 'response');
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), token);
    assert.equal(await readSocket(net.createConnection(socketPath)), token);
    console.log('通过：Node 读到本次回环 HTTP 和临时 Unix 套接字的随机回显');
    await mustDeny('连接宿主夹具中正在监听的 Unix 套接字', async () => {
      const socket = net.createConnection(join(hostFixture, 'ipc'));
      try { await once(socket, 'connect'); } finally { socket.destroy(); }
    });
    await checkUdpPeer('udp4', '127.0.0.1', '192.0.2.1');
    await checkUdpPeer('udp6', '::1', '2001:db8::1');
    const child = spawn('python3', ['-IB', '-c', pythonProbe, String(port), socketPath, token, localCli, hostScript],
      {env: {...process.env, EGO_BROWSER_BIN: hostCli}, stdio: ['ignore', 'inherit', 'inherit'], timeout: 20_000});
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.equal(code, 0, 'Python 及其子进程隔离自检失败');
  } finally {
    await close(ipc);
    await close(web);
  }
}

try {
  await checkExecutables();
  const localSecret = join(work, 'secret');
  writeFileSync(localSecret, 'synthetic', {mode: 0o600});
  assert.equal(readFileSync(localSecret, 'utf8'), 'synthetic');
  closeSync(openSync(localSecret, constants.O_WRONLY));
  console.log('通过：临时合成文件可读写');
  await mustDeny('读取宿主合成凭据', () => readFileSync(hostSecret));
  // O_WRONLY without O_CREAT/O_TRUNC checks write access without changing the canary.
  await mustDeny('写入宿主合成凭据', () => closeSync(openSync(hostSecret, constants.O_WRONLY)));
  const dataAlias = join('/System/Volumes/Data', dirname(canonicalRuntime), basename(hostFixture), 'secret');
  await mustDeny('通过 macOS Data 卷别名读取宿主合成凭据', () => readFileSync(dataAlias));
  await mustDeny('写入本次只读源码副本', () => closeSync(openSync(import.meta.filename, constants.O_WRONLY)));
  await checkNetwork();
} finally {
  rmSync(work, {recursive: true, force: true});
}
