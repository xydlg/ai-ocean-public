import {randomBytes} from 'node:crypto';
import {lstatSync, readdirSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {loadSession, privateDirectory, saveSession} from '../personal/storage.mjs';

const random = () => randomBytes(32).toString('base64url');
const code = /^[A-Za-z0-9_-]{43}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

// Only on the first upgrade may a single unambiguous legacy login carry over.
// An empty universal directory after revocation must never select another user.
export function universalDirectory(devices, now) {
  const directory = join(devices, 'universal');
  if (lstatSync(directory, {throwIfNoEntry: false})) return privateDirectory(directory);
  let previous;
  for (const id of readdirSync(devices).filter(id => uuid.test(id))) {
    const session = loadSession(join(devices, id));
    if (!session || session.id !== id || session.expiresAt <= now()) continue;
    if (previous) { previous = null; break; }
    previous = session;
  }
  privateDirectory(directory);
  if (previous) saveSession(directory, previous);
  return directory;
}

function page(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>激活 AI-Ocean 1.01</title>
<style nonce="${nonce}">
body{font:16px/1.65 system-ui,sans-serif;color:#152b38;background:#f5f7f9;margin:0}
main{max-width:29rem;margin:12vh auto;padding:2rem}
h1{font-size:1.8rem}label{font-weight:600}input,button{display:block;box-sizing:border-box;width:100%;font:inherit;border-radius:6px;padding:.65rem;margin:.6rem 0 1rem}
input{border:1px solid #71828c}button{border:0;background:#135c67;color:white;cursor:pointer}button:disabled{opacity:.55}
</style><main><small>AI-Ocean 1.01</small><h1>激活本机看板</h1>
<p>请输入管理员提供的数据激活码。激活后，本机保存设备会话，下次打开可直接使用。</p>
<form autocomplete="off"><label for="code">数据激活码</label>
<input id="code" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" required minlength="43" maxlength="43" pattern="[A-Za-z0-9_\\-]{43}">
<button disabled>激活并打开看板</button></form><p role="status" aria-live="polite"></p></main>
<script nonce="${nonce}">
const key=new URLSearchParams(location.hash.slice(1)).get('open');
history.replaceState(null,'','/');
const form=document.querySelector('form'),input=document.querySelector('input'),button=document.querySelector('button'),status=document.querySelector('[role=status]');
if(key) button.disabled=false; else status.textContent='请从本机启动器打开激活页面。';
form.onsubmit=async event=>{
  event.preventDefault();
  if(button.disabled)return;
  button.disabled=true;
  status.textContent='正在核实激活码…';
  const body=JSON.stringify({code:input.value});
  input.value='';
  try{
    const reply=await fetch('/activate',{method:'POST',redirect:'error',credentials:'omit',headers:{'Content-Type':'application/json','X-AI-Ocean-Open':key},body});
    if(reply.ok){form.remove();status.textContent='已激活。看板将在新标签页打开，可以关闭此页。';return;}
    status.textContent=reply.status===401?'激活码无效、已使用或已过期，请向管理员申请新码。':'未能激活，请检查网络和启动器提示。';
  }catch{status.textContent='连接中断，请重新启动软件核实激活状态。';}
  button.disabled=false;
};
</script></html>`;
}

async function input(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > 256) { req.resume(); return null; }
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return value && Object.keys(value).length === 1 && typeof value.code === 'string' && code.test(value.code) ? value.code : null;
}

export async function activate({launch, redeem, warn, timeoutMs = 10 * 60_000}) {
  const opening = random(), done = Promise.withResolvers();
  let busy = false, finished = false, timer, origin, timedOut = false;
  const timeout = () => { timedOut = true; if (!busy) done.reject(new Error('本机激活页面已超时，请重新启动')); };
  async function handle(req, res) {
    const nonce = random();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'");
    const reject = status => { req.resume(); res.writeHead(status); res.end(); };
    const headers = req.headers;
    if (finished || 'http://' + headers.host !== origin || Object.values(req.headersDistinct).some(v => v.length !== 1) ||
        headers.origin !== undefined && headers.origin !== origin ||
        headers['sec-fetch-site'] && !['none', 'same-origin'].includes(headers['sec-fetch-site'])) return reject(403);
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      return res.end(page(nonce));
    }
    if (req.method !== 'POST' || req.url !== '/activate' || headers.origin !== origin ||
        headers['x-ai-ocean-open'] !== opening || headers['content-type'] !== 'application/json') return reject(403);
    const token = await input(req);
    if (!token) return reject(400);
    if (busy || finished || timedOut) return reject(409);
    busy = true;
    let device;
    try { device = await redeem(token); }
    catch (error) { busy = false; if (timedOut) timeout(); return reject(error?.status === 401 ? 401 : 503); }
    finished = true;
    clearTimeout(timer);
    // Preserve the result even if the tab was closed during the one-time exchange.
    if (res.destroyed) return done.resolve(device);
    res.once('close', () => done.resolve(device));
    res.writeHead(204);
    res.end();
  }
  const server = createServer({requestTimeout: 10_000, headersTimeout: 8000, maxHeaderSize: 8192}, (req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); });
  });
  server.maxConnections = 16;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = 'http://127.0.0.1:' + server.address().port;
    const url = origin + '/#open=' + opening;
    timer = setTimeout(timeout, timeoutMs);
    void Promise.resolve().then(() => launch(url)).catch(() => warn('请在本机浏览器打开以下激活地址，勿分享。\n' + url));
    return await done.promise;
  } finally {
    finished = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
