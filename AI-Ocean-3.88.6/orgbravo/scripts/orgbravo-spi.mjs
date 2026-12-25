import {parseArgs} from 'node:util';
import {generateCallback, prepareSubscriptions, SpiAdminError} from '../src/orgbravo/spi-admin.mjs';
import {spiServices} from '../src/orgbravo/spi-protocol.mjs';

const usage = `企业乙中心管理员离线订阅工具
node scripts/orgbravo-spi.mjs generate --service 服务类型 --out 新任务资料
node scripts/orgbravo-spi.mjs check --config 现有配置 [--task 任务资料 ...]
node scripts/orgbravo-spi.mjs append --config 现有配置 --task 任务资料 [--task 任务资料 ...] --out 新候选配置
所有文件使用绝对路径。输入权限为 0400 或 0600，输出目录权限为 0700。
生成后在私有资料中填写任务 id 字符串和 accountIds 字符串数组。密钥仅保存在私有文件中。
支持的服务类型
${spiServices.join('\n')}`;

function optionsFor(command, args) {
  const file = {type: 'string'};
  const tasks = {type: 'string', multiple: true};
  const commands = {
    generate: {service: file, out: file},
    check: {config: file, task: tasks},
    append: {config: file, task: tasks, out: file},
  };
  const invalid = () => new SpiAdminError('命令参数无效，请使用 --help 查看用法。');
  if (!Object.hasOwn(commands, command)) throw invalid();
  const options = commands[command];
  let parsed;
  try {
    parsed = parseArgs({args, options, tokens: true});
  } catch {
    throw invalid();
  }
  const {tokens, values} = parsed;
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option' || !token.value || seen.has(token.name) && token.name !== 'task') throw invalid();
    seen.add(token.name);
  }
  if (Object.keys(options).some(key => !(command === 'check' && key === 'task') && !seen.has(key))) throw invalid();
  return values;
}

async function main([command, ...args]) {
  if (command === '--help' && !args.length) {
    console.log(usage);
    return;
  }
  const {config, task = [], service, out = null} = optionsFor(command, args);
  if (command === 'generate') {
    await generateCallback(service, out);
    console.log('已生成私有回调资料，请在文件中填写任务 ID 和广告户 ID。');
    return;
  }
  const {added, total} = await prepareSubscriptions(config, task, out);
  const result = command === 'check' ? '校验通过' : '已生成候选配置';
  console.log(`${result}，待追加 ${added} 项，共 ${total} 项订阅。`);
}

if (import.meta.main) {
  process.umask(0o077);
  await main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof SpiAdminError ? error.message : '订阅资料处理失败，请检查文件、目录及权限。');
    process.exitCode = 1;
  });
}
