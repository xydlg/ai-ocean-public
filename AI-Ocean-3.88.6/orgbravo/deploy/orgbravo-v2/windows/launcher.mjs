import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {clientBuild, clientProtocol, inspectClient, readClientConfig} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {deviceCommand} from './orgbravo-win-import.mjs';

const run = promisify(execFile);
const picker = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$dialog = [System.Windows.Forms.OpenFileDialog]::new()
$dialog.Title = '企业乙投放工作台  ·  请选择管理员为本机签发的设备配置'
$dialog.Filter = '企业乙设备配置 (*.json)|*.json'
$dialog.FileName = 'client.json'
$dialog.RestoreDirectory = $true
try {
  if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.FileName) }
} finally { $dialog.Dispose() }
`;

async function chooseDevice() {
  console.log('首次使用，请选择管理员单独发给你的 client.json。');
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const {stdout} = await run(shell, ['-NoLogo', '-NoProfile', '-STA', '-Command', picker], {windowsHide: true});
    return stdout;
  } catch {
    throw new Error('无法打开文件选择窗口。请确认 Windows PowerShell 可用。');
  }
}

async function show(url) {
  console.log('工作台地址  ' + url);
  try {
    await run(join(process.env.SystemRoot, 'explorer.exe'), [url], {windowsHide: true, timeout: 10000});
  } catch {
    console.log('如果未自动打开，请将上方地址复制到浏览器。');
  }
}

export async function launch(config) {
  if (!config.token || !config.centerUrl) throw new Error('未找到企业乙设备配置。');
  const personal = {...config, gptSource: 'local'};
  try {
    return await startClient(personal);
  } catch (error) {
    if (error.cause?.code !== 'EADDRINUSE') throw error;
    const current = await inspectClient(personal);
    if (!current?.url) throw new Error('端口已占用，请退出旧版企业乙后重试。');
    return {url: current.url};
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--version') {
    console.log(JSON.stringify({build: clientBuild, protocol: clientProtocol, platform: process.platform, arch: process.arch}));
    return;
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 64 位 Windows 上运行。');
  if (args[0] === '--bind-profile' || args[0] === '--unbind-profile') {
    await deviceCommand(args);
    console.log(args[0] === '--bind-profile' ? '已绑定本机企业乙浏览器档案。请重新打开工作台。' :
      '已解除本机企业乙浏览器档案绑定。请重新打开工作台。');
    return;
  }
  const interactive = !args.length;
  if (!interactive && (args.length !== 1 || args[0] !== '--no-browser')) throw new Error('请双击企业乙投放工作台启动。');
  let config = readClientConfig();
  if (!config.token && interactive) {
    const file = await chooseDevice();
    if (!file) return;
    await deviceCommand(['--config', file]);
    config = readClientConfig();
  }
  const app = await launch(config);
  if (app.close) {
    const stop = () => void app.close().catch(() => { process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGBREAK', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    console.log('已启用本机个人 GPT 登录。看板运行期间请保留此窗口。');
  }
  if (interactive) await show(app.url);
  else console.log(app.url);
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
