import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, statfs, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { callbackUrl, requireApplication } from "../api/applications.mjs";

const sizeLimit = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const encoder = new TextEncoder();
const ttl = 10 * 60 * 1000;
const provider = "https://api.oceanengine.com/open_api/oauth2/access_token/";
const headers = {
  "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const htmlHeaders = { ...headers, "Content-Type": "text/html; charset=utf-8" };

function tokenPresent(token) {
  return typeof token === "string" && token.length > 0 && token.length <= 4096 && !/[\s\p{Cc}]/u.test(token);
}

function matchesApp(value, appId) {
  return value === appId || (Number.isSafeInteger(value) && String(value) === appId);
}

function validPair(data, appId) {
  return tokenPresent(data?.access_token) && tokenPresent(data?.refresh_token) &&
    (data.app_id === undefined || matchesApp(data.app_id, appId));
}

function expiresAt(issued, duration) {
  const seconds = typeof duration === "string" && /^\d+$/.test(duration) ? Number(duration) : duration;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  const expires = issued + seconds * 1000;
  return Number.isSafeInteger(expires) ? expires : null;
}

export function exchangeBody(appId, secret, authCode) {
  return JSON.stringify({ app_id: JSON.rawJSON(appId), secret, auth_code: authCode });
}

async function exchange(authCode, appId, secret, fetchImpl) {
  const response = await fetchImpl(provider, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: exchangeBody(appId, secret, authCode),
  });
  const text = await limitedText(response.body);
  // Only unquoted numeric values with 16+ integer digits or an exponent can lose integer precision.
  // Strings that resemble these values may conservatively select the same lossless parser.
  const needsSource = /(?:^|[:,\[])\s*-?(?:\d{16}|[\d.]+[eE])/.test(text);
  const payload = JSON.parse(text, needsSource ? (key, value, context) =>
    Number.isInteger(value) && !Number.isSafeInteger(value) ? context.source : value : undefined);
  const data = payload?.data;
  if (!response.ok || payload?.code !== 0 || !validPair(data, appId)) {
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

async function checkDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o077))
    throw new Error("STATE_DIRECTORY must be private and owned by this service");
}

async function confirmGrant(path, directory, tenant, appId, lastVerified) {
  if (lastVerified.path === path &&
      lastVerified.version === recordVersion(await lstat(path, { bigint: true }))) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await file.stat({ bigint: true });
    if (!actual.isFile() || actual.nlink !== 1n || actual.uid !== BigInt(process.geteuid()) || actual.size > sizeLimit || (actual.mode & 0o077n))
      throw new Error("invalid grant file");
    const record = JSON.parse(await limitedText(file.createReadStream()));
    if (["tenant", "gateway_token", "_app_id"].some(key => Object.hasOwn(record, key)) ||
        (record.business !== undefined && record.business !== tenant) || !matchesApp(record.app_id, appId) ||
        !tokenPresent(record.access_token) || !tokenPresent(record.refresh_token))
      throw new Error("incomplete grant file");
    // A previous callback may have published the name but failed to confirm directory durability.
    await syncDirectory(directory);
    lastVerified.path = path;
    lastVerified.version = recordVersion(actual);
  } finally { await file.close(); }
}

export async function pendingDirectory(state) {
  if (!isAbsolute(state || "")) throw new Error("STATE_DIRECTORY must be absolute");
  await checkDirectory(state);
  const directory = join(state, ".pending");
  try {
    await mkdir(directory, {mode: 0o700});
    await syncDirectory(state);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  await checkDirectory(directory);
  return directory;
}

function grantName(code) {
  return createHash("sha256").update(code).digest("hex") + ".json";
}

export async function saveGrant({directory, code, tenant, appId, source, issued, data, tryPublish}) {
  requireApplication(tenant, appId);
  if (!validPair(data, appId)) throw new Error("invalid grant");
  await checkDirectory(directory);
  const target = join(directory, grantName(code));
  const record = {
    business: tenant, app_id: appId, source, received_at: new Date(issued).toISOString(),
    access_token: data.access_token, refresh_token: data.refresh_token,
    access_token_expires_at: expiresAt(issued, data.expires_in),
    refresh_token_expires_at: expiresAt(issued, data.refresh_token_expires_in),
    advertiser_ids: data.advertiser_ids || [],
  };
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

export function createHandler({ tenant, secret, directory, fetchImpl = fetch, appId,
  redirectUri, allowStateless = "0" }, profile) {
  if (tenant !== undefined && tenant !== profile.tenant) throw new Error("OE_TENANT mismatch");
  requireApplication(profile.tenant, appId);
  const registered = callbackUrl(profile.tenant);
  if (redirectUri !== undefined && redirectUri !== registered) throw new Error("OE_CALLBACK_URL mismatch");
  if (!["0", "1"].includes(allowStateless)) throw new Error("OE_ALLOW_STATELESS_CALLBACK must be 0 or 1");
  if (typeof secret !== "string" || !secret.trim() || !isAbsolute(directory || ""))
    throw new Error("Invalid OAuth application configuration");
  const callback = new URL(registered);

  const link = `<p><a href="?start=1">${profile.start}</a></p>`;
  const html = (message, showStart) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${profile.title}</title><main><h1>${profile.title}</h1><p>${message}</p>${showStart ? link : ""}</main></html>`;
  const landing = html(profile.ready + "请在同一浏览器完成授权。新授权须由管理员核验后启用。", true);
  const saved = Buffer.from(html(profile.saved, false));
  const savedHeaders = { ...htmlHeaders, "Content-Length": saved.length };
  const cookieKey = profile.cookieName + "=";
  const cookie = (value, age) => `${cookieKey}${value}; Path=${callback.pathname}; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
  const authorization = new URL("https://open.oceanengine.com/audit/oauth.html");
  authorization.search = new URLSearchParams({ app_id: appId, redirect_uri: callback.href });

  const states = new Map();
  const pending = new Set();
  const exchanges = [];
  const lastVerified = {};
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
        for (const [state, { expiry }] of states) {
          if (expiry > now) break;
          states.delete(state);
        }
        if (states.size >= 256) return page(429, "授权请求较多，请稍后重试。");
        const state = profile.prefix + randomBytes(24).toString("hex");
        const session = randomBytes(24).toString("hex");
        states.set(state, { expiry: now + ttl, session });
        res.writeHead(302, { ...headers, "Set-Cookie": cookie(session, ttl / 1000), Location: authorization.href + "&state=" + state });
        return res.end();
      }
      if (params.has("start") || new Set(params.keys()).size !== params.size ||
          (params.has("code") && (!profile.codeKeys.includes("code") || params.has("auth_code"))))
        return page(400, "回调参数重复或冲突，请重新发起。", true);
      if ((params.has("app_id") && params.get("app_id") !== appId) ||
          (params.has("redirect_uri") && params.get("redirect_uri") !== registered))
        return page(403, "授权应用不匹配，请重新发起。", true);
      const state = params.get("state");
      const cookies = (req.headers.cookie || "").split(";").map(v => v.trim());
      const localCookies = cookies.filter(v => v.startsWith(cookieKey));
      if (state?.startsWith(profile.foreignPrefix) || cookies.some(v => v.startsWith(profile.foreignCookie + "=")))
        return page(403, profile.wrongApp, true);
      const browser = states.get(state);
      const localFlow = browser?.expiry > now && localCookies.length === 1 && localCookies[0] === cookieKey + browser.session;
      if (localFlow) {
        // Consume before the first await, including cancellation, duplicate grants and failed exchanges.
        states.delete(state);
        res.setHeader("Set-Cookie", cookie("", 0));
      }
      if (params.has("error")) return page(400, "本次授权未完成，可重新发起。", true);
      const codes = profile.codeKeys.flatMap(key => params.getAll(key));
      if (codes.length !== 1 || !codes[0] || codes[0].length > 1024 || /[\s\p{Cc}]/u.test(codes[0]))
        return page(400, "需要巨量引擎返回的单个有效 auth_code。", true);
      // Never downgrade a supplied state or an existing browser session to a direct callback.
      if (!localFlow && (allowStateless !== "1" || state !== null || localCookies.length))
        return page(403, "本次授权链接或浏览器会话不匹配，请重新发起。", true);

      // Platform callbacks have no local browser session. Each code has its own durable record.
      const name = grantName(codes[0]);
      const target = join(directory, name);
      if (pending.has(name)) return page(409, "这次授权正在处理。");
      if (pending.size >= 4) return page(429, "授权请求较多，请稍后重试。");
      // Reserve before the snapshot. Older requests may still publish a new grant.
      const earlier = [...pending];
      pending.add(name);
      try {
        await checkDirectory(directory);
        const received = "本次授权已接收，可关闭此页。";
        const atQuota = exchanges.length === 30 && exchanges[0] > performance.now() - 60000;
        if (atQuota || lastVerified.path === target) {
          try {
            await confirmGrant(target, directory, profile.tenant, appId, lastVerified);
            return page(200, received);
          } catch (error) { if (error.code !== "ENOENT") throw error; }
          if (atQuota) return page(429, "授权请求较多，请稍后重试。");
        }
        const [entries, disk] = await Promise.all([readdir(directory), statfs(directory).catch(error => error)]);
        if (entries.includes(name)) {
          await confirmGrant(target, directory, profile.tenant, appId, lastVerified);
          return page(200, received);
        }
        const exchangeTime = performance.now();
        while (exchanges.length && exchanges[0] <= exchangeTime - 60000) exchanges.shift();
        if (exchanges.length >= 30) return page(429, "授权请求较多，请稍后重试。");
        if (disk instanceof Error) throw disk;
        const occupied = entries.length + earlier.filter(other => !entries.includes(other)).length;
        if (disk.bavail * disk.bsize < 8 * 1024 * 1024 || occupied >= 1000)
          return page(503, `暂时无法保存授权，请联系${profile.contact}。`);
        exchanges.push(exchangeTime);
        const issued = Date.now();
        let data;
        try { data = await exchange(codes[0], appId, secret, fetchImpl); }
        catch {
          console.error(profile.tenant + "_exchange_failed");
          return page(502, "未能从巨量引擎取得令牌，请从授权页重新发起。", true);
        }
        await saveGrant({directory, code: codes[0], tenant: profile.tenant, appId, issued, data,
          source: localFlow ? "browser_state_verified" : "platform_callback", tryPublish: profile.tryPublish});
        res.writeHead(200, savedHeaders);
        return res.end(saved);
      } finally {
        pending.delete(name);
      }
    } catch {
      console.error(profile.tenant + "_callback_internal_error");
      return page(503, `暂未能确认授权已保存，请联系${profile.contact}。`);
    }
  };
}

export const isMain = meta => meta.main ?? (process.argv[1] && meta.url === pathToFileURL(process.argv[1]).href);

export async function serve(handler, port, secret) {
  const { OE_TENANT: tenant, OE_APP_ID: appId, OE_CALLBACK_URL: redirectUri, OE_CALLBACK_PORT: configuredPort,
    OE_ALLOW_STATELESS_CALLBACK: allowStateless, STATE_DIRECTORY: state } = process.env;
  if (!tenant) throw new Error("Missing OE_TENANT");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (configuredPort !== undefined && configuredPort !== String(port)))
    throw new Error("OE_CALLBACK_PORT mismatch");
  if (allowStateless !== undefined && allowStateless !== "0") throw new Error("OAuth state required");
  const directory = await pendingDirectory(state);
  const server = createServer({ headersTimeout: 8000, requestTimeout: 15000, maxHeaderSize: 8192 },
    handler({ tenant, appId, redirectUri, secret, directory, allowStateless: "0" }));
  server.keepAliveTimeout = 5000;
  server.maxConnections = 64;
  server.listen(port, "127.0.0.1");
  process.once("SIGTERM", () => server.close());
}

if (isMain(import.meta)) throw new Error("Use oauth/start.mjs <tenant>");
