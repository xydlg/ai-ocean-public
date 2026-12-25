import {fork} from 'node:child_process';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
import {prepareWorkspaceDirectory} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {bindWorker, localChannel} from '../runtime/local-channel.mjs';

function installedBrowser() {
  const override = process.env.AI_OCEAN_BROWSER_EXECUTABLE;
  const candidates = override ? [override] : process.platform === 'win32'
    ? [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA].filter(Boolean)
      .flatMap(root => [join(root,'Google/Chrome/Application/chrome.exe'),join(root,'Microsoft/Edge/Application/msedge.exe')])
    : ['/Applications',join(homedir(),'Applications')].flatMap(root =>
      ['Google Chrome','Microsoft Edge'].map(name => join(root,name+'.app','Contents/MacOS',name)));
  const path = candidates.find(file => isAbsolute(file) && existsSync(file));
  if (!path) throw new Error('请先安装 Google Chrome 或 Microsoft Edge，再打开软件。');
  return path;
}

export async function startBrowser({directory}) {
  if (process.env.AI_OCEAN_STANDALONE !== '1' || !directory) throw new Error('缺少本机专用浏览器配置。');
  const executable = installedBrowser();
  await prepareWorkspaceDirectory();
  const endpoint = localChannel();
  const env = {AI_OCEAN_BROWSER_DIR:resolve(directory), AI_OCEAN_BROWSER_CHANNEL:JSON.stringify(endpoint.channel)};
  try { bindWorker(env); } catch (error) { endpoint.close(); throw error; }
  let child, ended, closing;
  const close = () => closing ??= (async () => {
    try {
      if (child?.connected) child.disconnect();
      const timer = setTimeout(() => child?.kill('SIGKILL'),15_000);
      try { await ended; } finally { clearTimeout(timer); }
    } finally { bindWorker(undefined); endpoint.close(); }
  })();
  try {
    child = fork(new URL('../../deploy/ubuntu-center/browser/service.mjs',import.meta.url),['serve'],{
      env:{...process.env,...env,AI_OCEAN_BROWSER_EXECUTABLE:executable},execArgv:[],
      stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
    ended = new Promise(resolve => { child.once('exit',resolve); child.once('error',resolve); });
    let diagnostic = '';
    child.stderr.setEncoding('utf8').on('data',chunk => { diagnostic = (diagnostic + chunk).slice(-1024); });
    await new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(new Error('启动专用浏览器超时。')),60_000);
      const done = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
      child.once('error',done);
      child.once('message',message => done(message === 'ready' ? null : new Error('专用浏览器启动失败。')));
      ended.then(() => done(new Error(diagnostic.trim().split('\n').at(-1) || '专用浏览器已退出。')));
    });
    return {close};
  } catch (error) { await close(); throw error; }
}
