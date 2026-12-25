import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,open,readFile,rename,rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {probeDashboardHealth} from './dashboard-launch-check.mjs';

const label='com.ai-ocean.dashboard-watchdog';
const directory=join(homedir(),'Library','Application Support','AI-Ocean','dashboard-watchdog');
const intervalSeconds=30;
const outageThreshold=3;
const execFileAsync=promisify(execFile);
const descriptions={
  ready:'看板健康检查通过',
  free:'端口没有监听者（连接被拒绝）',
  old:'看板缺少当前版所需的能力',
  timeout:'健康检查超时',
  'wrong-service':'响应的应用标识与 AI-Ocean 看板不符',
  'invalid-response':'健康响应无效、不完整或超过 8 KiB',
  'connection-error':'健康连接失败'
};

function describe({status,httpStatus}) {
  return status==='http-error'?`健康接口返回 HTTP ${httpStatus}`:descriptions[status];
}

function plistString(value) {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u.test(value)) {
    throw new Error('LaunchAgent 路径含有 XML 不支持的字符');
  }
  const entities={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;','\r':'&#13;'};
  return `<string>${value.replace(/[&<>"'\r]/gu,character=>entities[character])}</string>`;
}

export function renderLaunchAgent({port,notify=false,nodePath=process.execPath,
  scriptPath=fileURLToPath(import.meta.url),stateDirectory=directory}) {
  const args=[nodePath,scriptPath,'tick','--port',String(port),'--state-dir',stateDirectory];
  if (notify) args.push('--notify');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${plistString(label)}
  <key>ProgramArguments</key>
  <array>
${args.map(value=>`    ${plistString(value)}`).join('\n')}
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${intervalSeconds}</integer>
  <key>Umask</key>
  <integer>${0o077}</integer>
  <key>StandardOutPath</key>
  ${plistString(join(stateDirectory,'events.log'))}
  <key>StandardErrorPath</key>
  ${plistString(join(stateDirectory,'errors.log'))}
</dict>
</plist>
`;
}

async function readState(file) {
  try {
    const state=JSON.parse(await readFile(file,'utf8'));
    if (Number.isInteger(state?.port) && Number.isInteger(state.failures) &&
        state.failures>=0 && state.failures<=outageThreshold) return state;
  } catch (error) {
    if (error.code!=='ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function writeState(file,state) {
  const temporary=`${file}.${randomUUID()}.tmp`;
  const handle=await open(temporary,'wx',0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state)+'\n');
    } finally {
      await handle.close();
    }
    await rename(temporary,file);
  } catch (error) {
    await rm(temporary,{force:true});
    throw error;
  }
}

// launchd runs a single tick at a time for this label. The manual check never writes state.
export async function runWatchdogSample({port,stateDirectory,notify,log=console.log,warn=console.error}) {
  await mkdir(stateDirectory,{recursive:true,mode:0o700});
  const file=join(stateDirectory,'state.json');
  const previous=await readState(file);
  const failures=previous?.port===port?previous.failures:0;
  const health=await probeDashboardHealth(port);
  const next=health.status==='ready'?0:Math.min(failures+1,outageThreshold);
  if (previous?.port!==port || next!==failures) await writeState(file,{port,failures:next});

  const lost=next===outageThreshold && failures<outageThreshold;
  const recovered=next===0 && failures===outageThreshold;
  if (!lost && !recovered) return;
  const address=`127.0.0.1:${port}`;
  const time=new Date().toISOString();
  const message=lost
    ? `看板健康检查连续 ${outageThreshold} 次失败（${address}，本次检查显示${describe(health)}）。请核对本机看板。`
    : `看板健康检查已恢复（${address}）。`;
  log(`[${time}] ${message}`);
  try {
    await notify?.(message);
  } catch {
    warn(`[${time}] macOS 通知命令执行失败，事件已写入监测日志。`);
  }
}

async function notifyDesktop(message) {
  await execFileAsync('/usr/bin/osascript',[
    '-e','on run argv\n  display notification (item 1 of argv) with title "AI-Ocean 看板监测"\nend run',message
  ],{timeout:3000,maxBuffer:8192});
}

const help=`用法
  node scripts/dashboard-watchdog.mjs check [--port 4317]
  node scripts/dashboard-watchdog.mjs preview [--port 4317] [--notify]

check 只查询一次本机健康接口。preview 将 LaunchAgent 配置写到标准输出。
端口优先使用 --port，其次使用 AI_OCEAN_PORT，默认 4317。
启用代理后每 ${intervalSeconds} 秒采样，连续 ${outageThreshold} 次失败和首次恢复各记录一次。
日志目录为 ${directory}。使用 --notify 可在启用代理后同时请求 macOS 通知。
`;

async function main() {
  const {positionals,values}=parseArgs({allowPositionals:true,options:{
    port:{type:'string'},'state-dir':{type:'string'},notify:{type:'boolean'},help:{type:'boolean',short:'h'}
  }});
  if (values.help || positionals.length===0) {
    process.stdout.write(help);
    return;
  }
  const [command]=positionals;
  if (positionals.length!==1 || !['check','preview','tick'].includes(command)) {
    throw new Error('未知命令，请查看 --help');
  }
  if ((values['state-dir']!==undefined && command!=='tick') || (values.notify && command==='check')) {
    throw new Error('此命令不接受该选项，请查看 --help');
  }
  const input=values.port ?? (process.env.AI_OCEAN_PORT || '4317');
  const port=Number(input);
  if (!/^\d+$/u.test(input) || !Number.isInteger(port) || port<1 || port>65535) {
    throw new Error('看板端口应为 1 至 65535 的整数');
  }
  if (command==='preview') {
    process.stdout.write(renderLaunchAgent({port,notify:values.notify}));
  } else if (command==='check') {
    const health=await probeDashboardHealth(port);
    console.log(`http://127.0.0.1:${port}/api/health ${describe(health)}`);
    if (health.status!=='ready') process.exitCode=1;
  } else {
    const stateDirectory=values['state-dir'];
    if (!stateDirectory || !isAbsolute(stateDirectory)) throw new Error('监测状态目录必须为绝对路径');
    await runWatchdogSample({port,stateDirectory,notify:values.notify?notifyDesktop:undefined});
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`[${new Date().toISOString()}] 看板监测执行失败（${error.message}）`);
    process.exitCode=2;
  }
}
