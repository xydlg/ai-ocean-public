import {resolve} from 'node:path';
import {clientBuild, clientProtocol, clientVersion, inspectClient, readClientConfig} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';

const usage = '用法为 node scripts/orgbravo-release-launch.mjs --config 客户端配置路径 或 --version';

async function launch(config) {
  let client;
  try {
    client = await startClient(config);
  } catch (error) {
    if (error.cause?.code !== 'EADDRINUSE') throw error;
    const running = await inspectClient(config);
    if (!running) throw new Error(`${clientVersion} 本机端口已被占用，未能核实同一配置的企业乙服务`, {cause: error});
    if (!running.url) throw new Error(`企业乙 ${running.build} 正在运行，请先退出该版本，再启动 ${clientBuild}。`, {cause: error});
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
  if (args.length !== 2 || args[0] !== '--config' || !args[1]) throw new Error(usage);

  process.umask(0o077);
  const config = readClientConfig(resolve(args[1]));
  if (!config.token) throw new Error('找不到客户端配置文件，请指定签发的 client.json。');
  console.log(`企业乙投放看板 ${clientVersion} ${await launch(config)}`);
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
