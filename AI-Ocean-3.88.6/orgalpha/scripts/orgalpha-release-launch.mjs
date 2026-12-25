import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {clientBuild, clientProtocol, clientVersion, inspectClient, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {startClient} from '../src/orgalpha/client.mjs';

const usage = '用法为 node scripts/orgalpha-release-launch.mjs [--config 企业甲设备配置路径] 或 --open 或 --version';

async function launch(config) {
  let client;
  try {
    client = await startClient(config);
  } catch (error) {
    if (error.cause?.code !== 'EADDRINUSE') throw error;
    const running = await inspectClient(config);
    if (!running) throw new Error(`${clientVersion} 本机端口已被占用，未能核实同一配置的企业甲服务`, {cause: error});
    if (!running.url) throw new Error(`企业甲 ${running.build} 正在运行，请先退出该版本，再启动 ${clientBuild}。`, {cause: error});
    return running.url;
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => void client.close().catch(() => { process.exitCode = 1; }));
  }
  return client.url;
}

async function main(args) {
  if (args.length === 1 && args[0] === '--version') {
    console.log(JSON.stringify({version: clientVersion, build: clientBuild, protocol: clientProtocol}));
    return;
  }
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const open = args.length === 1 && args[0] === '--open';
  if (!open && args.length && (args.length !== 2 || args[0] !== '--config' || !args[1]?.trim())) throw new Error(usage);

  process.umask(0o077);
  const config = readClientConfig(args[1] ?? process.env.AI_OCEAN_ORGALPHA_20_CONFIG);
  if (!open && !config.token) throw new Error('未找到企业甲设备配置，请先导入管理员签发的 client.json。');
  const url = await launch(config);
  console.log(`企业甲投放工作台 ${clientVersion} ${url}`);
  if (open && process.platform === 'darwin') {
    try { await promisify(execFile)('/usr/bin/open', [url], {timeout: 10_000}); }
    catch { console.error('无法启动默认浏览器，请在本机浏览器打开上方地址。'); }
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
