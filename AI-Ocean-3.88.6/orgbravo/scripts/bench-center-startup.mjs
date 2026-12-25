// Each observation imports one production entry in a fresh Node process. No listener or collector is started.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const entries = ['src/simple/server.mjs', 'src/simple/collector-server.mjs'];
if (process.argv[2] === '--sample') {
  const root = pathToFileURL(resolve(process.argv[3]) + '/');
  const paths = new Set();
  registerHooks({load(url, context, next) {
    if (url.startsWith(root.href)) paths.add(fileURLToPath(url));
    return next(url, context);
  }});
  const start = performance.now();
  await import(new URL(process.argv[4], root));
  const ms = performance.now() - start;
  let bytes = 0, lines = 0;
  for (const file of paths) {
    const source = readFileSync(file);
    bytes += source.length;
    lines += source.toString('utf8').trimEnd().split('\n').length;
  }
  console.log(JSON.stringify({ms, modules: paths.size, bytes, lines}));
} else {
  const current = fileURLToPath(new URL('../', import.meta.url));
  const roots = process.argv[2] ? [resolve(process.argv[2]), current] : [current];
  for (const entry of entries) {
    const results = roots.map(root => ({root, samples: []}));
    for (let i = -3; i < 21; i++) {
      // Alternate order to distribute process startup and system-load fluctuations.
      for (const result of i % 2 ? [...results].reverse() : results) {
        const raw = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--sample', result.root, entry]);
        const {ms, ...loaded} = JSON.parse(raw);
        result.loaded = loaded;
        if (i >= 0) result.samples.push(ms);
      }
    }
    console.log(JSON.stringify({node: process.version, entry, trials: 21, results: results.map(({root, loaded, samples}) => {
      samples.sort((a, b) => a - b);
      return {root, ...loaded, p50Ms: +samples[10].toFixed(3), p95Ms: +samples[19].toFixed(3)};
    })}));
  }
}
