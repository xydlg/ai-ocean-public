import {execFile} from 'node:child_process';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {clientBuild, clientProtocol, defaultPort, inspectClient, readClientConfig} from '../src/orgalpha/client-config.mjs';
import {startClient} from '../src/orgalpha/client.mjs';
import {deviceCommand} from './orgalpha-win-import.mjs';

async function chooseDevice() {
  const launcher = resolve(import.meta.dirname, '../../企业甲投放工作台.exe');
  try {
    const {stdout} = await promisify(execFile)(launcher, ['--choose-device'], {windowsHide: true});
    return stdout;
  } catch {
    throw new Error('无法打开文件选择窗口，请在命令行使用 --import 加设备文件的绝对路径。');
  }
}

export async function launch(config) {
  if (!config.token || !config.centerUrl) throw new Error('未找到企业甲设备配置。');
  const personal = {...config, gptSource: 'local'};
  const existing = await inspectClient(personal);
  if (existing?.url) return {url: existing.url};
  if (existing) throw new Error(`企业甲 ${existing.build} 正在运行，请先退出该版本，再启动 ${clientBuild}。`);
  try {
    return await startClient(personal);
  } catch (error) {
    if (error.cause?.code !== 'EADDRINUSE') throw error;
    const current = await inspectClient(personal);
    if (!current?.url) throw new Error('端口已占用，无法核实相同配置的企业甲工作台。请退出占用程序后重试。');
    return {url: current.url};
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--version') {
    console.log(JSON.stringify({company: 'orgalpha', build: clientBuild, protocol: clientProtocol, port: defaultPort,
      platform: process.platform, arch: process.arch}));
    return;
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 64 位 Windows 上运行。');
  if (args[0] === '--import' && args.length <= 2) {
    const file = args[1] ?? await chooseDevice();
    if (!file) return;
    const result = await deviceCommand(['--config', file]);
    console.log(result.message ?? '本机已导入该企业甲设备。');
    return;
  }
  if (['--bind-profile', '--unbind-profile', '--personal-gpt'].includes(args[0])) {
    await deviceCommand(args);
    console.log('企业甲本机设置已保存，请重新打开工作台。');
    return;
  }
  const interactive = !args.length;
  if (!interactive && (args.length !== 1 || args[0] !== '--no-browser')) throw new Error('请双击企业甲投放工作台启动。');
  let config = readClientConfig();
  if (!config.token && interactive) {
    console.log('首次使用，请选择企业甲管理员单独发给你的 client.json。');
    const file = await chooseDevice();
    if (!file) return;
    await deviceCommand(['--config', file]);
    config = readClientConfig();
  }
  const app = await launch(config);
  if (app.close) {
    const stop = () => void app.close().catch(() => { process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGBREAK', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    console.log('使用当前 Windows 用户的个人 GPT 登录。看板运行期间请保留此窗口。');
  }
  console.log(interactive ? '工作台地址  ' + app.url : app.url);
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
