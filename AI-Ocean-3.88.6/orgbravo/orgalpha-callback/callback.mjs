import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, stat, statfs, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const sizeLimit = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();
const ttl = 10 * 60 * 1000;
const provider = "https://api.oceanengine.com/open_api/oauth2/access_token/";
const headers = {
  "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const htmlHeaders = { ...headers, "Content-Type": "text/html; charset=utf-8" };
const defaults = {
  title: "巨量引擎授权", start: "开始授权", ready: "授权回调已就绪。", contact: "应用管理员",
  saved: "授权已接收并保存，可关闭此页。", policyName: "oceanengine",
  cookieName: "__Secure-oceanengine_oauth", prefix: "dd.", codeKeys: ["auth_code"],
};

function tokenPresent(token) {
  return typeof token === "string" && token.length <= 4096 && token.trim().length > 0;
}

function expiresAt(issued, duration) {
  const seconds = typeof duration === "string" && /^\d+$/.test(duration) ? Number(duration) : duration;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const expires = issued + seconds * 1000;
  return Number.isSafeInteger(expires) ? expires : null;
}

async function exchange(authCode, appId, secret, profile, fetchImpl) {
  const response = await fetchImpl(provider, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ app_id: JSON.rawJSON(appId), secret, ...profile.exchangeParams, auth_code: authCode }),
  });
  const text = await limitedText(response.body);
  // Only unquoted numeric values with 16+ integer digits or an exponent can lose integer precision.
  // Strings that resemble these values may conservatively select the same lossless parser.
  const needsSource = /(?:^|[:,\[])\s*-?(?:\d{16}|[\d.]+[eE])/.test(text);
  const payload = JSON.parse(text, needsSource ? (key, value, context) =>
    Number.isInteger(value) && !Number.isSafeInteger(value) ? context.source : value : undefined);
  const data = payload?.data;
  if (!response.ok || payload?.code !== 0 || !tokenPresent(data?.access_token) || !tokenPresent(data?.refresh_token)) {
    const requestId = String(payload?.request_id || "");
    console.error(profile.policyName + "_exchange_failed", response.status, Number(payload?.code),
      /^[a-z0-9_-]{1,80}$/i.test(requestId) ? requestId : "-");
    throw new Error("provider rejected exchange");
  }
  return data;
}

async function limitedText(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > sizeLimit) throw new Error("record size limit exceeded");
    chunks.push(chunk);
  }
  return utf8.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes));
}

async function syncDirectory(directory, openDirectory = open) {
  const dir = await openDirectory(directory, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

function recordVersion(info) {
  return `${info.dev}/${info.ino}/${info.ctimeNs}/${info.size}`;
}

async function confirmGrant(path, directory, appId, lastVerified) {
  if (lastVerified.path === path &&
      lastVerified.version === recordVersion(await lstat(path, { bigint: true }))) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.size > sizeLimit || (actual.mode & 0o077n)) throw new Error("invalid grant file");
    const record = JSON.parse(await limitedText(file.createReadStream()));
    if (String(record.app_id) !== appId || !tokenPresent(record.access_token) || !tokenPresent(record.refresh_token))
      throw new Error("incomplete grant file");
    // A previous callback may have published the name but failed to confirm directory durability.
    await syncDirectory(directory);
    lastVerified.path = path;
    lastVerified.version = recordVersion(actual);
  } finally { await file.close(); }
}

function saveGrant(directory, target, record, tryPublish) {
  const bytes = encoder.encode(JSON.stringify(record) + "\n");
  if (bytes.length > sizeLimit) throw new Error("grant too large for the refresh reader");
  return tryPublish?.(directory, target, bytes) ?? publishBytes(directory, target, bytes);
}

const asyncFiles = { open, link, unlink };
export async function publishBytes(directory, target, bytes, files = asyncFiles) {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const file = await files.open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally { await file.close(); }
    await files.link(temporary, target);
  } finally { await files.unlink(temporary); }
  await syncDirectory(directory, files.open);
}

export function createHandler({ secret, directory, fetchImpl = fetch, appId = process.env.OE_APP_ID,
  redirectUri = process.env.OE_CALLBACK_URL }, overrides) {
  const profile = { ...defaults, ...overrides };
  if (typeof appId !== "string" || !/^[1-9][0-9]{0,18}$/.test(appId) || typeof secret !== "string" || !secret.trim() || !isAbsolute(directory || ""))
    throw new Error("Invalid OAuth application configuration");
  const callback = new URL(redirectUri);
  if (callback.origin !== "https://center.example.invalid" || callback.username || callback.password ||
      callback.href !== callback.origin + callback.pathname || !/^\/[A-Za-z0-9/_.~-]*$/.test(callback.pathname))
    throw new Error("OE_CALLBACK_URL must be a fixed HTTPS callback URL on center.example.invalid");

  const link = `<p><a href="?start=1">${profile.start}</a></p>`;
  const html = (message, showStart) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${profile.title}</title><main><h1>${profile.title}</h1><p>${message}</p>${showStart ? link : ""}</main></html>`;
  const landing = html(profile.ready + "登记本页网址后，即可前往巨量引擎选择投放账户。", true);
  const saved = Buffer.from(html(profile.saved, false));
  const savedHeaders = { ...htmlHeaders, "Content-Length": saved.length };
  const cookieKey = profile.cookieName + "=";
  const cookie = (value, age) => `${cookieKey}${value}; Path=${callback.pathname}; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
  const authorization = new URL("https://open.oceanengine.com/audit/oauth.html");
  authorization.search = new URLSearchParams({ app_id: appId, redirect_uri: callback.href, ...profile.authorizationParams });

  const states = new Map();
  const pending = new Set();
  const exchanges = [];
  const lastVerified = {}; // Cache identity only. Authorization records can be replaced by the refresher.
  return async (req, res) => {
    const page = (status, message, showStart = false) => {
      res.writeHead(status, htmlHeaders);
      res.end(html(message, showStart));
    };
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        return page(405, "请使用巨量引擎授权后的浏览器跳转。");
      }
      if (req.url.length > 4096) return page(414, "回调参数过长。");
      const url = req.url === callback.pathname ? callback : URL.parse(req.url, callback.origin);
      if (!url) return page(400, "回调地址无效。");
      if (url.origin !== callback.origin || url.pathname !== callback.pathname) return page(404, "地址不存在。");
      if (req.method === "HEAD") { res.writeHead(200, htmlHeaders); return res.end(); }
      const params = url.searchParams;
      if (!params.size) { res.writeHead(200, htmlHeaders); return res.end(landing); }
      const now = performance.now();
      if (params.size === 1 && params.get("start") === "1") {
        for (const [state, expiry] of states) {
          if (expiry > now) break;
          states.delete(state);
        }
        if (states.size >= 256) return page(429, "授权请求较多，请稍后重试。");
        const state = profile.prefix + randomBytes(24).toString("hex");
        states.set(state, now + ttl);
        res.writeHead(302, { ...headers, "Set-Cookie": cookie(state, ttl / 1000), Location: authorization.href + "&state=" + state });
        return res.end();
      }
      if (params.has("error")) return page(400, "本次授权未完成，可重新发起。", true);
      const codes = profile.codeKeys.flatMap(key => params.getAll(key));
      if (codes.length !== 1 || !codes[0] || codes[0].length > 1024 || /[\s\p{Cc}]/u.test(codes[0]))
        return page(400, "需要巨量引擎返回的单个有效 auth_code。", true);
      if (params.getAll("state").length > 1) return page(400, "授权标识重复。", true);
      const state = params.get("state") || "";
      const browserCookie = (req.headers.cookie || "").split(";").map(v => v.trim()).find(v => v.startsWith(cookieKey));
      if (profile.foreignPrefix && state.startsWith(profile.foreignPrefix))
        return page(403, profile.wrongApp, true);
      const localFlow = browserCookie !== undefined || state.startsWith(profile.prefix);
      if (localFlow && (browserCookie !== cookieKey + state || !(states.get(state) > now)))
        return page(403, "本次授权链接或浏览器会话不匹配，请重新发起。", true);

      // Platform callbacks have no local browser session. Each code has its own durable record.
      const name = createHash("sha256").update(codes[0]).digest("hex") + ".json";
      const target = join(directory, name);
      if (pending.has(name)) return page(409, "这次授权正在处理。");
      if (pending.size >= 4) return page(429, "授权请求较多，请稍后重试。");
      // Reserve before the snapshot. Older requests may still publish a new grant.
      const earlier = [...pending];
      pending.add(name);
      try {
        const received = "本次授权已接收，可关闭此页。";
        const atQuota = exchanges.length === 30 && exchanges[0] > performance.now() - 60000;
        if (atQuota || lastVerified.path === target) {
          try {
            await confirmGrant(target, directory, appId, lastVerified);
            return page(200, received);
          } catch (error) { if (error.code !== "ENOENT") throw error; }
          if (atQuota) return page(429, "授权请求较多，请稍后重试。");
        }
        const [entries, disk] = await Promise.all([readdir(directory), statfs(directory).catch(error => error)]);
        if (entries.includes(name)) {
          await confirmGrant(target, directory, appId, lastVerified);
          return page(200, received);
        }
        const exchangeTime = performance.now();
        while (exchanges.length && exchanges[0] <= exchangeTime - 60000) exchanges.shift();
        if (exchanges.length >= 30) return page(429, "授权请求较多，请稍后重试。");
        if (disk instanceof Error) throw disk;
        const occupied = entries.length + earlier.filter(other => !entries.includes(other)).length;
        if (disk.bavail * disk.bsize < 8 * 1024 * 1024 || occupied >= 1000)
          return page(503, `暂时无法保存授权，请联系${profile.contact}。`);
        if (localFlow) {
          if (!(states.get(state) > exchangeTime)) return page(403, "授权标识已使用或已过期。", true);
          states.delete(state);
          res.setHeader("Set-Cookie", cookie("", 0));
        }
        exchanges.push(exchangeTime);
        let data;
        try { data = await exchange(codes[0], appId, secret, profile, fetchImpl); }
        catch { return page(502, "未能从巨量引擎取得令牌，请从授权页重新发起。", true); }
        const issued = Date.now();
        await saveGrant(directory, target, {
          app_id: appId, source: localFlow ? "browser_state_verified" : "platform_callback",
          received_at: new Date(issued).toISOString(), access_token: data.access_token, refresh_token: data.refresh_token,
          access_token_expires_at: expiresAt(issued, data.expires_in),
          refresh_token_expires_at: expiresAt(issued, data.refresh_token_expires_in), advertiser_ids: data.advertiser_ids || [],
        }, profile.tryPublish);
        res.writeHead(200, savedHeaders);
        return res.end(saved);
      } finally {
        pending.delete(name);
      }
    } catch (error) {
      console.error(profile.policyName + "_callback_internal_error", error.code || error.name);
      return page(503, `暂未能确认授权已保存，请联系${profile.contact}。`);
    }
  };
}

export const isMain = meta => meta.main ?? (process.argv[1] && meta.url === pathToFileURL(process.argv[1]).href);

export async function serve(handler, port = Number(process.env.OE_CALLBACK_PORT || 8787)) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid OE_CALLBACK_PORT");
  const directory = process.env.STATE_DIRECTORY;
  if (!isAbsolute(directory || "")) throw new Error("STATE_DIRECTORY must be absolute");
  const info = await stat(directory);
  if (!info.isDirectory() || (info.mode & 0o077)) throw new Error("STATE_DIRECTORY must be private");
  const server = createServer({ headersTimeout: 8000, requestTimeout: 15000, maxHeaderSize: 8192 },
    handler({ secret: process.env.OE_APP_SECRET, directory }));
  server.keepAliveTimeout = 5000;
  server.maxConnections = 64;
  server.listen(port, "127.0.0.1");
}

if (isMain(import.meta)) await serve(createHandler);
