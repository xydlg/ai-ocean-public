import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const program = String.raw`
import os, runpy, socket, subprocess, sys
from pathlib import Path

target = Path(sys.argv[2])
if not target.is_absolute() or Path('/private/tmp') not in target.resolve().parents or target.is_symlink():
    raise SystemExit('截图目录须位于 /private/tmp 下')
if target.exists() and (not target.is_dir() or target.stat().st_uid != os.getuid() or any(target.iterdir())):
    raise SystemExit('请指定新的临时目录或本人所有的空目录')
os.umask(0o077)
runner = runpy.run_path('scripts/test-offline.py')
sys.path.insert(0, str(runner['SCRIPTS']))
from offline_deps import package_roots

node, python = Path(sys.argv[1]).resolve(), Path(sys.executable).resolve()
packages, roots = package_roots(runner['ROOT'], os.environ)
with runner['test_directory']() as base:
    env, fixtures = runner['setup'](base, node, python)
    source, outside, audit = base/'src', base/'host-fixture', base/'guard.log'
    env.update(MAC_CHROMIUM_TMPDIR=env['TMPDIR'], CFFIXED_USER_HOME=env['HOME'],
               PLAYWRIGHT_PATH=str(source/'scripts/offline-playwright.cjs'),
               OFFLINE_PLAYWRIGHT_PACKAGE=packages['PLAYWRIGHT_PATH'], TD_WORKBENCH_SCREENSHOTS='1')
    prefix = runner['sandbox_command'](base, node, python, roots, True)
    def invoke(*args):
        return subprocess.run([*prefix, str(node), *args], env=env, cwd=source, stdin=subprocess.DEVNULL).returncode
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as ipc:
        ipc.bind(str(outside/'ipc'))
        ipc.listen(1)
        status = invoke('scripts/check-offline.mjs', str(outside), str(base/'run'))
    if status or audit.read_text() != 'blocked ego-browser\n':
        raise SystemExit('离线沙箱自检失败')
    audit.write_text('')
    status = invoke('--test', '--test-reporter=tap', '--test-name-pattern=^Chromium', 'tests/orgbravo-production-e2e.test.mjs')
    if audit.stat().st_size or any((outside/key).read_text() != value for key, value in fixtures.items()):
        raise SystemExit('检测到宿主访问')
    if status:
        raise SystemExit('浏览器验收失败')
    images = {}
    for page in ['live', 'desk', 'analysis', 'managed', 'preferences', 'selection', 'inbox', 'safety', 'settlement', 'diagnostics',
                 'roster', 'team', 'maintenance', 'audit']:
        for size, width in [('wide', 1440), ('narrow', 390)]:
            path = Path(env['TMPDIR']) / f'{page}-{size}.png'
            if path.resolve() != path or not path.is_file():
                raise SystemExit('缺少截图 ' + path.name)
            data = path.read_bytes()
            if not data.startswith(b'\x89PNG\r\n\x1a\n') or int.from_bytes(data[16:20], 'big') != width:
                raise SystemExit('截图格式或尺寸错误 ' + path.name)
            images[path.name] = data
if base.exists():
    raise SystemExit('离线沙箱清理失败')
target.mkdir(mode=0o700, exist_ok=True)
for name, data in images.items():
    with (target/name).open('xb') as output:
        output.write(data)
print(f'已导出 {len(images)} 张合成数据截图至 {target}')
`;

if (process.argv.length !== 3 || !process.env.PLAYWRIGHT_PATH) {
  throw new Error('请设置 PLAYWRIGHT_PATH，再运行 node deploy/orgbravo-v2/acceptance/workbench-21.mjs /private/tmp/截图目录');
}
const {PATH, PLAYWRIGHT_PATH} = process.env;
const result = spawnSync('python3', ['-ISB', '-c', program, process.execPath, process.argv[2]], {
  cwd: fileURLToPath(new URL('../../../', import.meta.url)), stdio: 'inherit', env: {PATH, PLAYWRIGHT_PATH, LANG: 'en_US.UTF-8'},
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
