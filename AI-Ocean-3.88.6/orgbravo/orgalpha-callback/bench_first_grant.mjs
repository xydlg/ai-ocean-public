// node bench_first_grant.mjs DEPLOYED_SOURCE EXTRACTED_PREVIOUS_RELEASE [ROUNDS | --smoke]
// Synthetic provider, real loopback HTTP, private disk, and a new handler per version/block.
// Time the grant callback after a connection warmup. Browser authorization setup is outside the timer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const provisioned = process.argv.includes("--provisioned");
const [deployed, previous, option] = process.argv.slice(2).filter(arg => arg !== "--provisioned");
const smoke = option === "--smoke";
const rounds = smoke ? 1 : Number(option ?? 24);
if (!deployed || !previous || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 240 ||
    (!smoke && rounds % 6)) throw Error("Pass deployed and previous directories, then a multiple of six rounds (6–240) or --smoke");
const warmGrants = smoke ? 1 : 8;
const tenants = { orgalpha: "orgalpha/callback/", orgbravo: "orgbravo/callback/" };
const versions = ["deployed", "previous", "current"];
const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [1, 0, 2], [0, 2, 1]];
const advertiser = "9007199254740993";
const provider = "https://api.oceanengine.com/open_api/oauth2/access_token/";
const fixtureSecret = "offline-benchmark-fixture";

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

async function measure(handler, tenant, flow) {
  const directory = await mkdtemp(join(tmpdir(), "oe-first-grant-"));
  const appId = tenant === "orgalpha" ? "9000000000000101" : "123456789";
  const path = "/api/oauth/oceanengine/" + tenants[tenant];
  const redirectUri = "https://center.example.invalid" + path;
  // Model the observed service state after provisioning, separately from a just-created empty directory.
  const oldGrant = provisioned && tenant === "orgalpha";
  if (provisioned) {
    if (oldGrant) {
      const name = createHash("sha256").update("earlier-fixture").digest("hex") + ".json";
      await writeFile(join(directory, name), JSON.stringify({ app_id: appId, access_token: "old-fixture",
        refresh_token: "old-refresh", advertiser_ids: [advertiser] }), { mode: 0o600, flush: true });
    }
    const fd = await open(directory, "r");
    try { await fd.sync(); } finally { await fd.close(); }
  }
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ code: 0, data: { access_token: "sample-access", refresh_token: "sample-refresh",
      expires_in: 3600, refresh_token_expires_in: 86400, advertiser_ids: [advertiser] } });
  };
  const server = createServer(handler({ appId, redirectUri, directory, fetchImpl, secret: fixtureSecret }));
  try {
    await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
    const url = "http://127.0.0.1:" + server.address().port + path;
    const landing = await fetch(url);
    assert.equal(landing.status, 200);
    await landing.arrayBuffer();
    const elapsed = [];
    for (let i = 0; i <= warmGrants; i++) {
      const query = new URLSearchParams({ auth_code: "sample-" + i });
      const headers = {};
      if (flow === "browser") {
        const start = await fetch(url + "?start=1", { redirect: "manual" });
        await start.arrayBuffer();
        assert.equal(start.status, 302);
        const auth = new URL(start.headers.get("location"));
        assert.equal(auth.searchParams.get("redirect_uri"), redirectUri);
        const state = auth.searchParams.get("state");
        assert.ok(state);
        query.set("state", state);
        headers.cookie = start.headers.get("set-cookie").split(";")[0];
      }
      const endpoint = url + "?" + query;
      const startTime = performance.now();
      const result = await fetch(endpoint, { headers, redirect: "manual" });
      const body = await result.text();
      elapsed.push(performance.now() - startTime);
      assert.equal(result.status, 200);
      assert.match(body, /授权已接收并保存/);
      assert.equal(calls.length, i + 1);
      const { url: upstream, init } = calls[i];
      assert.equal(upstream, provider);
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), { app_id: Number(appId), secret: fixtureSecret,
        ...(tenant === "orgbravo" && { grant_type: "auth_code" }), auth_code: "sample-" + i });
    }
    // Read back every saved grant after timing, so fixture validation does not prime the next lookup.
    assert.equal((await readdir(directory)).length, elapsed.length + Number(oldGrant));
    for (let i = 0; i < elapsed.length; i++) {
      const file = join(directory, createHash("sha256").update("sample-" + i).digest("hex") + ".json");
      const record = JSON.parse(await readFile(file, "utf8"));
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal(record.app_id, appId);
      assert.equal(record.source, flow === "browser" ? "browser_state_verified" : "platform_callback");
      assert.deepEqual(record.advertiser_ids, [advertiser]);
      assert.equal(record.access_token, "sample-access");
      assert.equal(record.refresh_token, "sample-refresh");
      assert.equal(record.refresh_token_expires_at - record.access_token_expires_at, (86400 - 3600) * 1000);
    }
    return elapsed;
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

const raw = [];
const summary = [];
for (const tenant of Object.keys(tenants)) {
  const files = [pathToFileURL(resolve(deployed, tenant, "callback.mjs")),
    pathToFileURL(resolve(previous, "oceanengine-" + tenant, "callback.mjs")), new URL(tenant + ".mjs", import.meta.url)];
  const handlers = await Promise.all(files.map(async file => (await import(file)).createHandler));
  for (const flow of ["platform", "browser"]) {
    const blocks = [];
    for (let round = 0; round < rounds; round++) {
      const order = orders[round % orders.length];
      const times = {};
      for (const i of order) times[versions[i]] = await measure(handlers[i], tenant, flow);
      blocks.push(times);
      raw.push({ tenant, flow, round: round + 1, order: order.map(i => versions[i]), ms: times });
    }
    for (const stage of ["first", "warm"]) {
      const samples = {};
      for (const v of versions) samples[v] = blocks.map(b => stage === "first" ? b[v][0] :
        b[v].slice(1).reduce((a, e) => a + e, 0) / warmGrants);
      const comparisons = {};
      for (const v of versions.slice(0, 2)) {
        const ratios = samples[v].map((value, i) => value / samples.current[i]);
        comparisons[v] = { pairedMedianSpeedup: median(ratios), wins: ratios.filter(r => r > 1).length };
      }
      summary.push({ tenant, flow, stage, medianMs: Object.fromEntries(versions.map(v => [v, median(samples[v])])), comparisons });
    }
  }
}
console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, rounds, warmGrants,
  startingDirectory: provisioned ? "synced directories; one old Orgalpha fixture, zero Orgbravo" : "new empty directory",
  unit: "ms", method: "callback through full HTTP body and durable save; first is first grant on that handler; warm is mean of following new grants; platform exchange simulated; browser start outside timer",
  summary, raw }, null, 2));
