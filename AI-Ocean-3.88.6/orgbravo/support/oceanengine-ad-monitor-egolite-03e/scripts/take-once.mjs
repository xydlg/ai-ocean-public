import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const prefix = 'OCEAN_03E_RECEIPT ';
const collectorUrl = new URL('./collect-and-report.mjs', import.meta.url).href;
const scopeUrl = new URL('./legacy-scope.mjs', import.meta.url).href;

function options(argv) {
  const { values: v } = parseArgs({ args: argv, options: {
    account: {type:'string'}, name: {type:'string'}, timezone: {type:'string'},
    space: {type:'string'}, 'output-dir': {type:'string'}, resume: {type:'boolean'}, funnel: {type:'boolean'}
  }});
  if (!/^\d+$/u.test(v.account ?? '') || !v.name?.trim() || !v.timezone || !isAbsolute(v['output-dir'] ?? '')) {
    throw new Error('需要 --account 完整数字户号、--name 主播、--timezone IANA 时区和 --output-dir 绝对路径。');
  }
  new Intl.DateTimeFormat('zh-CN', { timeZone: v.timezone });
  if (v.space !== undefined && (!/^[1-9]\d*$/u.test(v.space) || !Number.isSafeInteger(Number(v.space)))) {
    throw new Error('--space 必须是上轮本任务的正整数空间编号。');
  }
  return { accountId:v.account, accountName:v.name.trim(), timeZone:v.timezone, outputDir:v['output-dir'],
    spaceId: v.space ? Number(v.space) : null, resume: v.resume === true,
    ...(v.funnel ? { includeFunnel: true } : {}) };
}

// 此函数以独立模块代码发送给 ego-browser。所有宿主输入都作为 JSON 参数传入。
async function collectInBrowser(config, moduleUrl, legacyScopeUrl, receiptPrefix) {
  const { spaceId, resume, ...reportOptions } = config;
  const entries = await listTaskSpaces();
  const entry = entries.find(s => s.id === spaceId);
  let task, page;
  if (!entry) {
    const name = config.accountName + '旧版只读取数 · ' + config.accountId;
    if (entries.some(s => s.name === name)) throw new Error('已有同名空间，请传入本任务上轮的 --space 编号。');
    task = await taskSpace(name);
    page = task.page('p1');
  } else {
    if (entry.ownership === 'agentDelegatedToUser' && !resume) throw new Error('浏览器控制权在用户手中，请等用户明确继续后使用 --resume。');
    if (entry.ownership === 'user') task = await claimTaskSpace(entry.id);
    else if (entry.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(entry.id);
    else if (entry.ownership === 'agent') task = await taskSpace(entry.id);
    else throw new Error('本任务空间当前不可用，请核对空间控制权。');
    const tabs = await task.tabs();
    const { matchesLegacyListAddress } = await import(legacyScopeUrl);
    const matches = tabs.filter(tab => matchesLegacyListAddress(tab?.url, config.accountId));
    if (matches.length !== 1) throw new Error('原工作区未找到唯一的本户旧版列表，请核对标签。');
    const tab = matches[0];
    page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
  }
  const { collectAndReport } = await import(moduleUrl);
  const result = await collectAndReport(page, reportOptions);
  console.log(receiptPrefix + JSON.stringify({ result, spaceId:task.spaceId, pageLabel:page.label }));
}

function browserStep(script) {
  const run = spawnSync('ego-browser', ['nodejs'], { input:script, encoding:'utf8', maxBuffer:4*1024*1024, timeout:900000 });
  if (run.error) throw run.error;
  const output = [run.stdout, run.stderr].filter(Boolean).join('\n');
  const line = output.split(/\r?\n/u).find(s => s.startsWith(prefix));
  if (run.status !== 0 || !line) throw new Error(output.trim() || 'ego-browser 没有返回本步完成凭据。');
  for (const notice of output.split(/\r?\n/u).filter(s => s.startsWith('[ego-browser:notice]'))) console.error(notice);
  return JSON.parse(line.slice(prefix.length));
}

export function takeOnce(argv, step = browserStep) {
  const launchAt = new Date().toISOString();
  const config = options(argv);
  const args = [config,collectorUrl,scopeUrl,prefix].map(value => JSON.stringify(value)).join(',');
  const { result, spaceId, pageLabel } = step('const run = ' + collectInBrowser.toString() + ';\nawait run(' + args + ');');
  if (!result || !Number.isSafeInteger(spaceId) || typeof pageLabel !== 'string' || !pageLabel) throw new Error('取数凭据不完整。');
  const finish = 'const task=await taskSpace(' + JSON.stringify(spaceId) + ');\n' +
    'await task.finish({keep:[' + JSON.stringify(pageLabel) + ']});\n' +
    'console.log(' + JSON.stringify(prefix + '{"finished":true}') + ');';
  try {
    if (step(finish)?.finished !== true) throw new Error('缺少结束凭据。');
  } catch (error) {
    throw new Error('已生成报告，结果页交回待核对。' + (result.reportPath ?? '') + '\n' + error.message, {cause:error});
  }
  return { ...result, spaceId, launchAt, commandDoneAt:new Date().toISOString() };
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try { console.log(JSON.stringify(takeOnce(process.argv.slice(2)))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
