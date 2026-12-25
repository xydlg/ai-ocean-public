import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const skills = ['oceanengine-ad-control-01', 'oceanengine-ad-create-01', 'oceanengine-ad-read-03'];
const support = [
  'oceanengine-ad-monitor-egolite', 'oceanengine-ad-monitor-egolite-02e',
  'oceanengine-ad-monitor-egolite-03e', 'oceanengine-ad-replicate-egolite',
];

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'ai-ocean-install-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = join(temp, 'codex-home');
  const env = { ...process.env, CODEX_HOME: home, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.OCEANENGINE_PROJECT_DIR;
  delete env.OCEANENGINE_KNOWLEDGE_DB;
  const run = (bin, args) => execFileSync(bin, args, { cwd: temp, env, encoding: 'utf8', timeout: 20000 });
  const install = (...options) => run('python3', [join(root, 'install.py'), ...options]);
  return { temp, home, installed: join(home, 'skills'), run, install };
}

test('随包提供可选企业乙技能，全新安装只注册三个正式技能，场次工具可完成收场复盘', t => {
  const { home, installed, run, install } = fixture(t);
  const packaged = readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.deepEqual(packaged, [...skills, 'orgbravo-experience']);
  assert.match(readFileSync(join(root, 'skills/orgbravo-experience/SKILL.md'), 'utf8'), /^name: orgbravo-experience$/m);
  install('--check');
  assert.equal(existsSync(home), false);
  install();
  assert.deepEqual(readdirSync(installed).sort(), skills);
  install();
  assert.deepEqual(readdirSync(installed).sort(), skills);
  for (const name of skills) {
    assert.equal(existsSync(join(installed, name, 'SKILL.md')), true);
  }
  for (const name of support) {
    assert.equal(existsSync(join(home, 'oceanengine-project/support', name, 'USAGE.md')), true);
  }
  const session = join(home, 'oceanengine-project/support/oceanengine-ad-monitor-egolite-02e/scripts/session.py');
  const opened = JSON.parse(run('python3', [session, 'start', '--session-id', 'fixture', '--anchor', '测试主播',
    '--accounts', '10001', '--time-zone', 'Asia/Taipei', '--goal', '测试复盘']));
  assert.equal(opened.knowledge.status, 'ready');
  const ended = JSON.parse(run('python3', [session, 'end', '--session', 'fixture']));
  assert.equal(ended.knowledge.status, 'reviewed');
  const demo = JSON.parse(run(process.execPath, [join(home, 'oceanengine-project/scripts/demo.mjs')]));
  assert.equal(demo.status, 'closed');
});

test('从安装链接运行草稿与选项命令，保留各自资源限制、标准流和退出码', t => {
  const {temp,home,install}=fixture(t);
  install();
  const template=join(temp,'template.json');
  writeFileSync(template,JSON.stringify({schema:'oceanengine-ad-template/v1',layers:[{key:'combined',
    source:{version:'zhiqing',level:'combined'},coverage:{videos:'complete'},videos:[{id:'123'}],
    fields:[{key:'marketingPurpose',role:'config',state:'known',value:'示例'}]}]}));
  const mock=join(temp,'mock-ego.mjs');
  writeFileSync(mock,`import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
    cp.spawnSync=(command,args,{input,timeout,maxBuffer,killSignal,encoding})=>({
      stdout:JSON.stringify({command,args,timeout,maxBuffer,killSignal,encoding,hasScript:input.includes('await import(')||input.includes('await listTaskSpaces()')}),
      stderr:'模拟错误输出',status:17});
    syncBuiltinESMExports();`);
  for (const [component,script,extra,timeout,maxBuffer,killSignal] of [
    [support[1],'amount-draft',['--project','9','--field','bid'],35_000,512*1024,'SIGKILL'],
    [support[3],'fill-draft',['--set','projectName=草稿'],55_000,1024*1024],
    [support[3],'select-videos',['--template',template,'--out',join(temp,'receipt.json')],300_000,2*1024*1024],
    [support[3],'pick-options',['--template',template,'--layer','combined','--fields','marketingPurpose'],55_000,1024*1024],
  ]) {
    const file=join(home,'oceanengine-project/support',component,'scripts',script+'.mjs');
    const result=spawnSync(process.execPath,['--import',mock,file,'--space-id','7','--page','p1','--account','8',...extra],
      {cwd:temp,encoding:'utf8',timeout:5000});
    assert.equal(result.status,17,result.stderr);
    assert.equal(result.stderr,'模拟错误输出');
    assert.deepEqual(JSON.parse(result.stdout),{command:'ego-browser',args:['nodejs'],timeout,maxBuffer,
      ...(killSignal && {killSignal}),encoding:'utf8',hasScript:true});
  }
});

test('从安装链接执行 Ego 模块并保留表单采集和旧版取数的独立回执', t => {
  const { temp, home, install } = fixture(t);
  install();
  const installedSupport = join(home, 'oceanengine-project', 'support');
  const output = join(temp, '新表单.json');
  const template = join(temp, '模板.json');
  writeFileSync(template, JSON.stringify({schema:'oceanengine-ad-template/v1', layers:[{
    key:'combined', source:{version:'zhiqing'},
    fields:[{key:'marketingPurpose', role:'config', state:'known', value:'直播「测试」'}],
  }]}));
  const capture = {source:{accountId:'008'}, coverage:{fields:'complete'}, sections:[{rows:[{field:'测试'}]}]};
  const mock = join(temp, '模拟浏览器.mjs');
  const api = `const listTaskSpaces = async () => [{id:7, ownership:'agent'}];
    const taskSpace = async () => ({pages:async () => [{label:'p1', evaluate:async (choose, item) => {
      if (choose.name !== 'choose' || item.account !== '008' || item.operation !== 'inspect') throw Error('不符的浏览器调用');
      return {status:'matched'};
    }}]});`;
  writeFileSync(mock, `import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    const runNode = cp.spawnSync;
    cp.spawnSync = (command, args, opts) => {
      if (command !== 'ego-browser' || args[0] !== 'nodejs') throw Error('预期模拟 Ego CLI');
      if (opts.input.includes('OCEAN_CAPTURE=')) {
        return {status:0, stdout:'浏览器输出\\n', stderr:'OCEAN_CAPTURE=' + ${JSON.stringify(JSON.stringify(capture))}};
      }
      if (opts.input.includes('OCEAN_03E_RECEIPT ')) {
        const result = opts.input.includes('await task.finish') ? {finished:true} : {result:{unitCount:0}, spaceId:7, pageLabel:'p1'};
        return {status:0, stdout:'[ego-browser:notice] 模拟提示\\n', stderr:'OCEAN_03E_RECEIPT ' + JSON.stringify(result)};
      }
      return runNode(process.execPath, ['--input-type=module','--eval', ${JSON.stringify(api)} + opts.input], {...opts, input:undefined});
    };
    syncBuiltinESMExports();`);
  const run = (component, command, args) => spawnSync(process.execPath,
    ['--import', mock, join(installedSupport, component, 'scripts', command + '.mjs'), ...args],
    {cwd:temp, encoding:'utf8', timeout:5000});
  const bound = ['--space-id','7','--page','p1','--account','008'];
  const picked = run(support[3], 'pick-options', [...bound, '--template',template,'--layer','combined','--fields','marketingPurpose']);
  assert.equal(picked.status, 0, picked.stderr);
  assert.deepEqual(JSON.parse(picked.stdout), {field:'marketingPurpose', expected:'直播「测试」', status:'matched'});
  const captured = run(support[3], 'read-form', [...bound, '--out',output]);
  assert.equal(captured.status, 0, captured.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), capture);
  assert.equal(lstatSync(output).mode & 0o777, 0o600);
  const repeated = run(support[3], 'read-form', [...bound, '--out',output]);
  assert.equal(repeated.status, 1, repeated.stderr);
  assert.match(repeated.stderr, /EEXIST/u);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), capture);
  assert.ok(!readdirSync(temp).some(name => name.endsWith('.tmp')));
  const taken = run(support[2], 'take-once', ['--account','008','--name','合成主播','--timezone','Asia/Taipei','--output-dir',temp]);
  assert.equal(taken.status, 0, taken.stderr);
  const { unitCount, spaceId } = JSON.parse(taken.stdout);
  assert.deepEqual({unitCount, spaceId}, {unitCount:0, spaceId:7});
  assert.deepEqual(taken.stderr.trim().split('\n'), Array(2).fill('[ego-browser:notice] 模拟提示'));
});

test('旧版读取组件和表单读取脚本可独立复制到带中文和空格的路径', t => {
  const { temp, run } = fixture(t);
  const legacy = join(temp, '旧版 取数');
  const readForm = join(temp, '表单 读取.mjs');
  cpSync(join(root, 'support', support[2], 'scripts'), legacy, {recursive:true});
  cpSync(join(root, 'support', support[3], 'scripts', 'read-form.mjs'), readForm);
  const entry = file => JSON.stringify(pathToFileURL(join(legacy, file)).href);
  const code = `
    const {readLegacyRound} = await import(${entry('read-legacy.mjs')});
    const {takeOnce} = await import(${entry('take-once.mjs')});
    console.log(JSON.stringify([typeof readLegacyRound, typeof takeOnce]));
  `;
  assert.deepEqual(JSON.parse(run(process.execPath, ['--input-type=module','--eval',code])), ['function','function']);
  assert.match(run(process.execPath, [readForm, '--help']), /--level combined\|project\|ad\|premium/u);
});

test('升级识别同一检出的四个旧安装链接，预检不写，重复升级保留无关技能', t => {
  const { home, installed, install } = fixture(t);
  mkdirSync(installed, { recursive: true });
  symlinkSync(root, join(home, 'oceanengine-project'), 'dir');
  for (const name of [...skills, ...support]) {
    symlinkSync(join(root, 'skills', name), join(installed, name), 'dir');
  }
  const unrelated = 'my-other-skill';
  mkdirSync(join(installed, unrelated));
  writeFileSync(join(installed, unrelated, 'SKILL.md'), 'my skill');
  assert.match(install('--check'), /待清理 4 个/);
  for (const name of support) {
    assert.equal(readlinkSync(join(installed, name)), join(root, 'skills', name));
  }
  assert.match(install(), /清理 4 个/);
  assert.match(install(), /清理 0 个/);
  assert.deepEqual(readdirSync(installed).sort(), [...skills, unrelated].sort());
  assert.equal(existsSync(join(installed, unrelated, 'SKILL.md')), true);
});

test('升级保留手工安装目录和指向其他目标的有效或悬空链接', t => {
  const { temp, installed, install } = fixture(t);
  mkdirSync(installed, { recursive: true });
  const [legacy, manual, valid, dangling] = support;
  symlinkSync(join(root, 'skills', legacy), join(installed, legacy), 'dir');
  mkdirSync(join(installed, manual));
  writeFileSync(join(installed, manual, 'SKILL.md'), 'manual');
  const other = join(temp, 'other-checkout');
  mkdirSync(other);
  symlinkSync(other, join(installed, valid), 'dir');
  const missing = join(other, 'skills', dangling);
  symlinkSync(missing, join(installed, dangling), 'dir');
  assert.match(install('--check'), /待清理 1 个/);
  assert.match(install(), /清理 1 个/);
  assert.equal(readdirSync(installed).includes(legacy), false);
  assert.equal(lstatSync(join(installed, manual)).isDirectory(), true);
  assert.equal(existsSync(join(installed, manual, 'SKILL.md')), true);
  assert.equal(readlinkSync(join(installed, valid)), other);
  assert.equal(readlinkSync(join(installed, dangling)), missing);
});
