import {once} from 'node:events';
import {createConnection} from 'node:net';
import {secureConnection} from '../../../src/runtime/local-channel.mjs';
import {channel, standalone, checkEnvironment, offline, privateSocket, problem, receive, send, socketPath} from './ipc.mjs';
import {pageMethods, mouseMethods, keyboardMethods} from './page.mjs';

async function readSource([command, option, code, ...rest]) {
  if (command !== 'nodejs' || rest.length || (option !== undefined && (option !== '-e' || !code))) {
    throw new Error('用法 ego-browser nodejs [-e <source>]');
  }
  if (option === '-e') return code;
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 40 * 1024 * 1024) throw new Error('浏览器程序超出容量。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function client(socket) {
  let sequence = 0;
  const pending = new Map();
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    for (const {reject} of pending.values()) reject(problem('EGO_DISCONNECTED', '专用浏览器连接已断开，操作结果待核实。'));
    pending.clear();
  });
  receive(socket, ({id, value, error}) => {
    const call = pending.get(id);
    if (!call) return socket.destroy();
    pending.delete(id);
    if (error) call.reject(Object.assign(new Error(error.message), error));
    else call.resolve(value);
  });
  function rpc(op, fields = {}) {
    return new Promise((resolve, reject) => {
      if (socket.destroyed) throw problem('EGO_DISCONNECTED', '专用浏览器连接已断开。');
      const id = ++sequence;
      send(socket, {id, op, ...fields});
      pending.set(id, {resolve, reject});
    });
  }

  function pageFor(spaceId, {label, targetId, openedBy}) {
    const call = (method, args) => rpc('page', {spaceId, label, targetId, method, args});
    const page = {spaceId, label, targetId, openedBy, mouse: {}, keyboard: {}};
    for (const method of pageMethods) {
      page[method] = (...args) => {
        if (method === 'evaluate' || method === 'waitForFunction') {
          const fn = args[0], isFunction = typeof fn === 'function';
          if (!isFunction && typeof fn !== 'string') throw new TypeError('需要页面函数或表达式。');
          args[0] = {source: isFunction ? Function.prototype.toString.call(fn) : fn, isFunction, hasArgument: args[1] !== undefined};
        }
        return call(method, args);
      };
    }
    for (const method of mouseMethods) page.mouse[method] = (...args) => call('mouse.' + method, args);
    for (const method of keyboardMethods) page.keyboard[method] = (...args) => call('keyboard.' + method, args);
    return page;
  }

  async function taskSpace(key, options) {
    const {entry, tabs} = await rpc('open', {key, options});
    const {id: spaceId, name, ownership, profileId} = entry;
    const pages = new Map();
    const page = tab => {
      const previous = pages.get(tab.label);
      if (previous && previous.targetId !== tab.targetId) throw problem('EGO_TARGET_CHANGED', '原标签目标已变化。');
      if (!previous) pages.set(tab.label, pageFor(spaceId, tab));
      return pages.get(tab.label);
    };
    tabs.forEach(page);
    const list = async () => (await rpc('tabs', {spaceId})).map(tab => ({...tab, page: page(tab)}));
    return {spaceId, name, profileId, ownership, tabs: list,
      page(label) {
        if (!pages.has(label)) throw problem('EGO_PAGE_MISSING', '没有对应的专用标签。');
        return pages.get(label);
      },
      pages: async () => (await list()).map(tab => tab.page),
      newPage: async () => page(await rpc('newPage', {spaceId})),
      finish: options => rpc('finish', {spaceId, options, targets: [...pages.values()].map(p => p.targetId)}),
    };
  }
  const profileId = process.env.AI_OCEAN_BROWSER_PROFILE_ID;
  if (await rpc('hello', {version:1, offline, profileId}) !== true) throw new Error('专用浏览器握手失败。');
  const unsupported = async () => { throw problem('EGO_UNSUPPORTED', '专用浏览器不支持接管其他工作区。'); };
  return {listTaskSpaces: () => rpc('list'), taskSpace, claimTaskSpace: unsupported, takeOverTaskSpace: unsupported};
}

checkEnvironment();
const source = await readSource(process.argv.slice(2));
if (!standalone) privateSocket();
const socket = standalone ? secureConnection(channel) : createConnection(socketPath);
await once(socket, standalone ? 'secureConnect' : 'connect');
try {
  // Only this local CLI runs trusted application code. The daemon never imports
  // worker source. Preserve top-level await and absolute file: module imports.
  Object.assign(globalThis, await client(socket));
  await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
} finally {
  socket.end();
}
