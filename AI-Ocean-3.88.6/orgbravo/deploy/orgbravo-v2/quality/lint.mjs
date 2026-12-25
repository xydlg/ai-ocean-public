import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join, relative, resolve} from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(import.meta.url);
const versions = {eslint: '10.8.1', '@eslint/js': '10.0.1', globals: '16.5.0'};
const targets = [
  'src/orgbravo/**/*.{mjs,js,cjs}',
  'scripts/orgbravo-*.mjs',
  'tests/orgbravo-*.mjs',
  'deploy/orgbravo-v2/acceptance/**/*.mjs',
  'deploy/orgbravo-v2/mac/test/**/*.{mjs,js,cjs}',
  'deploy/orgbravo-v2/quality/lint.mjs',
  'src/distribution/orders.mjs',
  'src/simple/anchor-orders-source.mjs',
];
const browserFiles = [
  'src/orgbravo/web/**',
  'src/orgbravo/desktop-browser-worker.mjs',
  'src/orgbravo/desktop-inspection.mjs',
  'tests/orgbravo-advice-view.test.mjs',
  'tests/orgbravo-creation-web.test.mjs',
  'tests/orgbravo-desk.test.mjs',
  'tests/orgbravo-desktop-browser.test.mjs',
  'tests/orgbravo-desktop-inspection.test.mjs',
  'tests/orgbravo-desktop-recovery.test.mjs',
  'tests/orgbravo-insights.test.mjs',
  'tests/orgbravo-learning-web.test.mjs',
  'tests/orgbravo-production-e2e.test.mjs',
  'tests/orgbravo-room-modes-web.test.mjs',
  'tests/orgbravo-web.test.mjs',
  'tests/orgbravo-workbench.test.mjs',
];

function dependencies(directory) {
  const modules = resolve(directory, 'node_modules');
  for (const [name, version] of Object.entries(versions)) {
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')); }
    catch { throw new Error('无法读取依赖清单，请检查 ' + name + '@' + version); }
    if (manifest.name !== name || manifest.version !== version) throw new Error('静态检查需要 ' + name + '@' + version);
  }
  const {ESLint} = require(join(modules, 'eslint'));
  const {configs} = require(join(modules, '@eslint/js'));
  const globals = require(join(modules, 'globals'));
  return {ESLint, configs, globals};
}

async function main(args) {
  if (args.length !== 2 || args[0] !== '--dependencies' || !args[1].trim()) {
    throw new Error('用法为 node deploy/orgbravo-v2/quality/lint.mjs --dependencies 含有 node_modules 的目录');
  }
  if (process.versions.node.split('.')[0] !== '24') throw new Error('静态检查需要 Node.js 24');
  const {ESLint, configs, globals} = dependencies(args[1]);
  const eslint = new ESLint({
    cwd: root, overrideConfigFile: true, allowInlineConfig: false,
    overrideConfig: [
      configs.recommended,
      {files: targets, ignores: ['src/orgbravo/web/**'], languageOptions: {globals: globals.node}},
      {files: browserFiles, languageOptions: {globals: globals.browser}},
    ],
  });
  const results = await eslint.lintFiles(targets);
  let issues = 0;
  for (const {filePath, messages} of results) {
    issues += messages.length;
    for (const {line, column, ruleId, message} of messages) {
      console.error(`${relative(root, filePath)}:${line}:${column} ${ruleId ?? '解析错误'} ${message}`);
    }
  }
  console.log(`ESLint ${ESLint.version} 检查了 ${results.length} 个文件，发现 ${issues} 个问题。`);
  if (issues) process.exitCode = 1;
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
