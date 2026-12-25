import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

// Pass a directory containing the two baseline files as <tenant>/callback.mjs.
// The timing includes loopback HTTP, consuming the response, and durable grant writes.
// The provider is a deterministic in-process replacement in every measurement.
const [baseline] = process.argv.slice(2).filter(arg => arg !== "--large-list");
const largeList = process.argv.includes("--large-list");
const rounds = 9;
const counts = largeList ? { fresh: 6 } : { landing: 96, fresh: 16, duplicate: 96 };
const tenants = {
  orgalpha: "/api/oauth/oceanengine/orgalpha/callback/",
  orgbravo: "/api/oauth/oceanengine/orgbravo/callback/",
};

const nonces = [9007199254740993n, 10000000000000001n, 100000000000000001n, 1000000000000000001n];
const ids = largeList
  ? Array.from({ length: 10000 }, (_, i) => String(nonces[i % nonces.length] + BigInt(i)))
  : ["1000000000000001"];

function providerBody(encoding) {
  const values = encoding === "numeric" ? "[" + ids.join(",") + "]" : JSON.stringify(ids);
  return `{"code":0,"data":{"access_token":"sample-access","refresh_token":"sample-refresh","expires_in":86400,"refresh_token_expires_in":2592000,"advertiser_ids":${values}}}`;
}

async function runRound(module, path, body) {
  const { createHandler } = await import(module);
  const directory = await mkdtemp(join(tmpdir(), "oauth-bench-"));
  let exchanges = 0;
  const fetchImpl = async () => {
    exchanges++;
    return new Response(body);
  };
  const server = createServer(createHandler({
    directory, secret: "fixture", appId: "9007199254740993",
    redirectUri: "https://center.example.invalid" + path, fetchImpl,
  }));
  try {
    await new Promise((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + path;
    async function get(query = "") {
      const res = await fetch(url + query, { redirect: "error" });
      assert.equal(res.status, 200);
      await res.arrayBuffer();
    }
    for (let i = 0; i < 8; i++) await get();
    await get("?auth_code=warm");
    const result = {};
    for (const [scenario, count] of Object.entries(counts)) {
      const start = performance.now();
      for (let i = 0; i < count; i++) {
        if (scenario === "fresh") await get("?auth_code=sample-" + i);
        else if (scenario === "duplicate") await get("?auth_code=warm");
        else await get();
      }
      result[scenario] = (performance.now() - start) / count;
    }
    assert.equal(exchanges, counts.fresh + 1);
    const names = await readdir(directory);
    assert.equal(names.length, exchanges);
    const saved = JSON.parse(await readFile(join(directory, names[0]), "utf8"));
    assert.deepEqual(saved.advertiser_ids, ids);
    return result;
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ node: process.version, platform: process.platform, advertisers: ids.length,
  concurrency: 1, rounds, requestsPerRound: counts, metric: "median round mean ms/request" }));
async function compare(tenant, path, encoding) {
  const body = providerBody(encoding);
  const files = { after: new URL(tenant + ".mjs", import.meta.url) };
  if (baseline) files.before = pathToFileURL(resolve(baseline, tenant, "callback.mjs"));
  const samples = { before: [], after: [] };
  for (let i = 0; i < rounds; i++) {
    const entries = Object.entries(files);
    for (const [version, file] of i % 2 ? entries : entries.reverse()) {
      samples[version].push(await runRound(file, path, body));
    }
  }
  for (const scenario of Object.keys(counts)) {
    const result = { tenant, scenario, encoding };
    for (const version of Object.keys(files)) {
      const timings = samples[version].map(sample => sample[scenario]).sort((a, b) => a - b);
      result[version] = Number(timings[Math.floor(timings.length / 2)].toFixed(4));
    }
    if (baseline) result.speedup = Number((result.before / result.after).toFixed(3));
    console.log(JSON.stringify(result));
  }
}

for (const [tenant, path] of Object.entries(tenants)) {
  for (const encoding of largeList ? ["string", "numeric"] : ["string"]) {
    await compare(tenant, path, encoding);
  }
}
