import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHandler } from "./callback.mjs";

const appId = String(2n ** 53n + 3n);
const callbackUrl = new URL("https://center.example.invalid/oauth/callback/");
const sampleAdvertiser = String(2n ** 53n + 1n);

async function fixture(t, fetchImpl, handler = createHandler, registeredUrl = callbackUrl) {
  const directory = await mkdtemp(join(tmpdir(), "oauth-callback-test-"));
  const server = createServer(handler({ appId, redirectUri: registeredUrl.href, secret: "test-only-secret", directory, fetchImpl }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const url = new URL(registeredUrl.pathname, "http://127.0.0.1:" + server.address().port);
  return { directory, url, request: (query = "", opts = {}) => fetch(url.href + query, { redirect: "manual", ...opts }) };
}

const successfulExchange = () => new Response(
  `{"code":0,"data":{"access_token":"demo-access","refresh_token":"demo-refresh","expires_in":86400,"refresh_token_expires_in":2592000,"advertiser_ids":[${sampleAdvertiser}]}}`
);

test("the registration URL starts authorization for the configured application and validates the returned browser state", async t => {
  let calls = 0;
  const f = await fixture(t, async (url, opts) => {
    calls++;
    assert.equal(url, "https://api.oceanengine.com/open_api/oauth2/access_token/");
    assert.equal(opts.method, "POST");
    assert.equal(opts.redirect, "error");
    const payload = JSON.parse(opts.body, (key, value, context) => key === "app_id" ? context.source : value);
    assert.deepEqual(payload, { app_id: appId, secret: "test-only-secret", auth_code: "sample-grant" });
    return successfulExchange();
  });
  const landing = await f.request();
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /开始授权/);
  const start = await f.request("?start=1");
  assert.equal(start.status, 302);
  const target = new URL(start.headers.get("location"));
  assert.equal(target.origin + target.pathname, "https://open.oceanengine.com/audit/oauth.html");
  assert.equal(target.searchParams.get("app_id"), appId);
  assert.equal(target.searchParams.get("redirect_uri"), callbackUrl.href);
  const state = target.searchParams.get("state");
  const cookie = start.headers.get("set-cookie").split(";")[0];
  const query = "?auth_code=sample-grant&state=" + state;
  assert.equal((await f.request(query)).status, 403);
  assert.equal((await f.request("?auth_code=sample-grant&state=wrong", { headers: { cookie } })).status, 403);
  assert.equal(calls, 0);
  const complete = await f.request(query, { headers: { cookie } });
  assert.equal(complete.status, 200);
  assert.doesNotMatch(await complete.text(), /demo-access|demo-refresh|sample-grant/);
  assert.equal((await f.request(query, { headers: { cookie } })).status, 403);
  assert.equal(calls, 1);
  const [name] = await readdir(f.directory);
  const path = join(f.directory, name);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const grant = JSON.parse(await readFile(path, "utf8"));
  assert.equal(grant.source, "browser_state_verified");
  assert.equal(grant.app_id, appId);
  assert.deepEqual(grant.advertiser_ids, [sampleAdvertiser]);
  assert.equal(grant.access_token, "demo-access");
  assert.equal(grant.refresh_token, "demo-refresh");
  assert.equal(grant.refresh_token_expires_at - grant.access_token_expires_at, 29 * 86400000);
});

test("platform callbacks keep grants separate and deduplicate retried or concurrent callbacks", async t => {
  let calls = 0;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, async () => {
    calls++; entered(); await gate;
    return successfulExchange();
  });
  const first = f.request("?auth_code=direct-a&state=provider-state");
  await started;
  const duplicate = await f.request("?auth_code=direct-a");
  release();
  assert.equal(duplicate.status, 409);
  assert.equal((await first).status, 200);
  assert.equal((await f.request("?auth_code=direct-a")).status, 200);
  assert.equal(calls, 1);
  assert.equal((await f.request("?auth_code=direct-b")).status, 200);
  assert.equal(calls, 2);
  const names = await readdir(f.directory);
  assert.equal(names.length, 2);
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{64}\.json$/);
    assert.equal(JSON.parse(await readFile(join(f.directory, name), "utf8")).source, "platform_callback");
  }
});

test("small and large grants persist the complete private record", async t => {
  for (const count of [1, 4096]) {
    const ids = Array.from({ length: count }, (_, i) => String(BigInt(sampleAdvertiser) + BigInt(i)));
    const f = await fixture(t, async () => Response.json({ code: 0, data: {
      access_token: "sample-access", refresh_token: "sample-refresh", advertiser_ids: ids,
      expires_in: 3600, refresh_token_expires_in: 86400,
    } }));
    assert.equal((await f.request("?auth_code=single-grant")).status, 200);
    const [name] = await readdir(f.directory);
    const file = join(f.directory, name);
    const info = await stat(file);
    assert.equal(info.size > 64 * 1024, count > 1);
    assert.equal(info.mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(file, "utf8"));
    const issued = Date.parse(record.received_at);
    assert.ok(Number.isFinite(issued));
    assert.deepEqual(record, {
      app_id: appId, source: "platform_callback", received_at: record.received_at,
      access_token: "sample-access", refresh_token: "sample-refresh", advertiser_ids: ids,
      access_token_expires_at: issued + 3600_000, refresh_token_expires_at: issued + 86400_000,
    });
  }
});

test("a busy grant writer hands the next callback to the async file path and never overwrites a grant", async t => {
  const { tryPublish, writerReady } = await import("./grant-writer.mjs");
  assert.equal(await writerReady, true);
  const encode = text => new TextEncoder().encode(text);
  const firstRecord = JSON.stringify({ app_id: appId, access_token: "first-access", refresh_token: "first-refresh" });
  let firstWrite, secondWrite;
  const handler = options => createHandler(options, {
    tryPublish(directory, target, bytes) {
      // Issue both calls in the same JS turn, before the worker's completion can be delivered.
      firstWrite = tryPublish(directory, join(directory, "first.json"), encode(firstRecord));
      secondWrite = tryPublish(directory, target, bytes);
      return secondWrite;
    },
  });
  const f = await fixture(t, successfulExchange, handler);
  const response = await f.request("?auth_code=second");
  assert.equal(response.status, 200);
  assert.ok(firstWrite instanceof Promise);
  assert.equal(secondWrite, undefined);
  await firstWrite;
  const firstFile = join(f.directory, "first.json");
  const secondName = createHash("sha256").update("second").digest("hex") + ".json";
  const secondFile = join(f.directory, secondName);
  assert.equal(JSON.parse(await readFile(secondFile, "utf8")).access_token, "demo-access");
  assert.equal((await stat(secondFile)).mode & 0o777, 0o600);
  await assert.rejects(tryPublish(f.directory, firstFile, encode("replacement")), { code: "EEXIST" });
  assert.equal(await readFile(firstFile, "utf8"), firstRecord);
  assert.equal((await stat(firstFile)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(f.directory)).sort(), [secondName, "first.json"].sort());
});

test("a grant published by another writer during exchange is never replaced", async t => {
  const name = createHash("sha256").update("same-grant").digest("hex") + ".json";
  const content = JSON.stringify({ app_id: appId, access_token: "previous-access", refresh_token: "previous-refresh",
    received_at: "2026-01-01T00:00:00.000Z", source: "platform_callback", advertiser_ids: [sampleAdvertiser],
    access_token_expires_at: null, refresh_token_expires_at: null });
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    await writeFile(join(f.directory, name), content, { mode: 0o600, flag: "wx" });
    return successfulExchange();
  });
  const send = () => f.request("?auth_code=same-grant");
  const first = await send();
  assert.equal(first.status, 503);
  assert.doesNotMatch(await first.text(), /已接收并保存/);
  assert.equal((await send()).status, 200);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(f.directory), [name]);
  assert.equal(await readFile(join(f.directory, name), "utf8"), content);
});

test("invalid methods, missing parameters, provider rejection and incomplete tokens cannot save a grant", async t => {
  let calls = 0;
  const f = await fixture(t, async () => ++calls === 1
    ? Response.json({ code: 40111, request_id: "test-request" })
    : Response.json({ code: 0, data: { access_token: "incomplete" } }));
  assert.equal((await f.request("", { method: "POST" })).status, 405);
  assert.equal((await f.request("?state=only")).status, 400);
  assert.equal((await f.request("?auth_code=a&auth_code=b")).status, 400);
  assert.equal((await f.request("?auth_code=a&state=a&state=b")).status, 400);
  assert.equal((await f.request("?error=access_denied")).status, 400);
  assert.equal((await fetch(new URL("/other/callback/", f.url))).status, 404);
  assert.equal(calls, 0);
  assert.equal((await f.request("?auth_code=invalid")).status, 502);
  assert.equal((await f.request("?auth_code=incomplete")).status, 502);
  assert.deepEqual(await readdir(f.directory), []);
});

test("requires an explicit numeric application and an HTTPS callback with a fixed path", () => {
  const config = { appId, redirectUri: callbackUrl.href, directory: tmpdir(), secret: "test-only" };
  for (const value of ["", "-1", "01", "1.5", "x"]) {
    assert.throws(() => createHandler({ ...config, appId: value }));
  }
  for (const uri of ["https://oauth.example.invalid/cb", "http://center.example.invalid/cb",
    "https://u:p@center.example.invalid/cb", "https://center.example.invalid:8443/cb",
    "https://center.example.invalid/cb?k=v", "https://center.example.invalid/cb#fragment",
    "https://center.example.invalid/cb;unsafe"]) {
    assert.throws(() => createHandler({ ...config, redirectUri: uri }));
  }
});


const deployments = [
  { module: "./orgalpha.mjs", path: "orgalpha/callback/", title: "企业甲 · 巨量引擎授权",
    cookie: "__Secure-orgalpha_oauth", prefix: "dd.", fixedApp: "9000000000000101" },
  { module: "./orgbravo.mjs", path: "orgbravo/callback/", title: "企业乙巨量引擎授权",
    cookie: "__Secure-oceanengine_orgbravo_oauth", prefix: "td." },
];

for (const profile of deployments) {
  test(profile.title + "拒绝其他域名、非 HTTPS 或不匹配的回调路径", async () => {
    const { createHandler } = await import(profile.module);
    const config = { appId, directory: tmpdir(), secret: "test-only" };
    for (const base of ["https://other.invalid", "http://center.example.invalid",
      "https://center.example.invalid/other"]) {
      const redirectUri = base + "/api/oauth/oceanengine/" + profile.path;
      assert.throws(() => createHandler({ ...config, redirectUri }), /OE_CALLBACK_URL/);
    }
    const other = deployments.find(item => item !== profile);
    const redirectUri = "https://center.example.invalid/api/oauth/oceanengine/" + other.path;
    assert.throws(() => createHandler({ ...config, redirectUri }), /OE_CALLBACK_URL/);
  });

  test(profile.title + "使用 deploy.example.invalid 回调地址并保留原有授权", async t => {
    const { createHandler } = await import(profile.module);
    const registered = new URL(profile.path, "https://center.example.invalid/api/oauth/oceanengine/");
    const expectedApp = profile.fixedApp ?? appId;
    let calls = 0;
    const f = await fixture(t, async (_, options) => {
      calls++;
      const data = JSON.parse(options.body, (key, value, ctx) => key === "app_id" ? ctx.source : value);
      assert.equal(data.app_id, expectedApp);
      assert.equal(data.grant_type, profile.fixedApp ? undefined : "auth_code");
      return successfulExchange();
    }, createHandler, registered);
    const existing = join(f.directory, "orgbravo-token.json");
    await writeFile(existing, "existing report grant", { mode: 0o600 });
    const landing = await f.request();
    assert.ok((await landing.text()).includes(profile.title));
    assert.equal(landing.headers.get("cache-control"), "no-store");
    const start = await f.request("?start=1");
    assert.equal(start.status, 302);
    const params = new URL(start.headers.get("location")).searchParams;
    const state = params.get("state");
    assert.equal(params.get("app_id"), expectedApp);
    assert.equal(params.get("redirect_uri"), registered.href);
    assert.ok(state.startsWith(profile.prefix));
    assert.equal(params.get("material_auth"), profile.fixedApp ? null : "1");
    assert.equal(params.get("rid"), profile.fixedApp ? null : "3na1exvccmf");
    const [cookie, path] = start.headers.get("set-cookie").split("; ");
    assert.equal(cookie, profile.cookie + "=" + state);
    assert.equal(path, "Path=" + registered.pathname);
    const query = "?auth_code=registered-grant&state=" + state;
    assert.equal((await f.request(query, { headers: { cookie } })).status, 200);
    assert.equal((await f.request(query, { headers: { cookie } })).status, 403);
    assert.equal((await f.request("?code=second-grant")).status, profile.fixedApp ? 400 : 200);
    assert.equal(calls, profile.fixedApp ? 1 : 2);
    const names = (await readdir(f.directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    assert.equal(names.length, calls);
    for (const name of names) {
      const grant = JSON.parse(await readFile(join(f.directory, name), "utf8"));
      assert.equal(grant.app_id, expectedApp);
      assert.deepEqual(grant.advertiser_ids, [sampleAdvertiser]);
    }
    assert.equal(await readFile(existing, "utf8"), "existing report grant");
  });
}

test("the final directory slot is reserved for a single active exchange", { timeout: 5000 }, async t => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const f = await fixture(t, async () => {
    if (++calls === 1) { entered(); await gate; }
    return successfulExchange();
  });
  for (let i = 0; i < 999; i += 20) {
    const names = Array.from({ length: Math.min(20, 999 - i) }, (_, offset) => String(i + offset));
    await Promise.all(names.map(name => writeFile(join(f.directory, name), "")));
  }
  const first = f.request("?auth_code=final-slot");
  await started;
  try {
    assert.equal((await f.request("?auth_code=another-grant")).status, 503);
  } finally {
    release();
    assert.equal((await first).status, 200);
  }
  assert.equal(calls, 1);
  assert.equal((await readdir(f.directory)).length, 1000);
});

test("a blank issued credential is never published", async t => {
  const f = await fixture(t, async () => Response.json({
    code: 0, data: { access_token: "   ", refresh_token: "test-refresh" },
  }));
  assert.equal((await f.request("?auth_code=empty-result")).status, 502);
  assert.deepEqual(await readdir(f.directory), []);
});

test("previous grants must belong to the configured application and contain usable tokens", async t => {
  const f = await fixture(t, async () => successfulExchange());
  const q = "?auth_code=known-record";
  assert.equal((await f.request(q)).status, 200);
  const [file] = await readdir(f.directory);
  const path = join(f.directory, file);
  const grant = JSON.parse(await readFile(path, "utf8"));
  for (const record of [JSON.stringify({ ...grant, app_id: "42" }), "{", JSON.stringify({ ...grant, refresh_token: "" })]) {
    await writeFile(path, record);
    assert.equal((await f.request(q)).status, 503);
    assert.equal(await readFile(path, "utf8"), record);
  }
});

test("the provider exchange quota admits one final new grant and keeps completed grants readable", async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return successfulExchange(); });
  for (let i = 0; i < 29; i++) {
    assert.equal((await f.request("?auth_code=sample-" + i)).status, 200);
  }
  const responses = await Promise.all([29, 30].map(i => f.request("?auth_code=sample-" + i)));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
  assert.equal(calls, 30);
  assert.equal((await f.request("?auth_code=sample-0")).status, 200);
  assert.equal(calls, 30);
});
