import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RUNTIMES = {
    '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc': 'node-v24.24.0-win-x64/',
    'b555e011c8ba680002bdea35bfa1617a53a3b2113ea1974cea97a2ef5a454434': '企业乙投放工作台 2.2.1/app/runtime/win-x64/',
    '0bc1ffb10dba0794956cd6cbfbae62623ba65622809b890e4503bf5d2701a379': '企业乙投放工作台 2.3.0/app/runtime/win-x64/',
    'd2f2af440053025a924e40ff813372319a462d61ae87aa8e1500d512a63b8915': '企业乙投放工作台 2.4.0/app/runtime/win-x64/',
    '35d3f0809a59ce54fb311052fe3e14cb7b7ee6326c1f815c28a542a70c660c7d': '企业乙投放工作台 2.5.0/app/runtime/win-x64/',
    '6cc0dee12d1bfce639c4f776c0e42d9e16177f67a30bb1c097da68848f68d490': '企业乙投放工作台 2.6.0/app/runtime/win-x64/',
    '2b2013428f9ac64840117d8fcd48d4598be4ae5d63110e1740d6df2248db3f9a': '企业乙投放工作台 2.6.1/app/runtime/win-x64/',
    '24c5464e9c875997502d3680cf3df1755c349027c8b78e4365569272485eb167': '企业乙投放工作台 2.8.0/app/runtime/win-x64/',
    '245408fa27c3e3bbe8d8dc2080be4e05be757ac191f5eb5f433f846515a1c586': '企业乙投放工作台 3.1.0/app/runtime/win-x64/',
    '96c88753951c5b21de2be058940efce07e28154bcffef20e2947d79c9d94301f': '企业乙投放工作台 3.2.0/app/runtime/win-x64/',
}
VERSION = re.search(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$",
                    (ROOT / 'src/orgbravo/version.mjs').read_text(), re.M)[1]
DISPLAY_VERSION = VERSION.rsplit('.', 1)[0]
TITLE = '企业乙投放工作台 ' + VERSION
OMIT = {'scripts/orgbravo-import.mjs', 'scripts/orgbravo-upgrade.mjs', 'scripts/orgbravo-restore-knowledge.mjs',
        'scripts/orgbravo-release-launch.mjs', '导入企业乙设备.command', '打开投放看板.command'}


def install_runtime(path, runtime):
    archive = path.read_bytes()
    prefix = RUNTIMES.get(sha256(archive).hexdigest())
    if not prefix:
        raise ValueError(f'运行时压缩包摘要与发布记录不符 {path.name}')
    with ZipFile(BytesIO(archive)) as data:
        for name in ['node.exe', 'LICENSE']:
            (runtime / name).write_bytes(data.read(prefix + name))


def desktop(app, package, release):
    release.mkdir()
    subprocess.run(['node', '--input-type=module', '-e', """
import {readSources, desktopFiles, writeRelease} from './scripts/orgbravo-release-files.mjs';
const commands = ['打开投放看板.command', '导入企业乙设备.command'];
const sources = await readSources(commands);
await writeRelease(process.argv[1], [...await desktopFiles(sources), ...commands.map(p => [p, sources.get(p)])]);
""", str(release / 'Desktop')], cwd=ROOT, check=True)
    sources = {p.relative_to(release).as_posix(): p for p in (release / 'Desktop').rglob('*') if p.is_file()}
    if package:
        with ZipFile(package) as data:
            entries = [item for item in data.infolist() if not item.is_dir()]
            if sorted(item.filename for item in entries) != sorted(sources):
                raise ValueError('Desktop 文件清单与当前构建不符')
            for item in entries:
                source = sources[item.filename]
                if item.file_size != source.stat().st_size or data.read(item) != source.read_bytes():
                    raise ValueError(f'Desktop 文件与当前构建不符 {item.filename}')
    for source in sources.values():
        relative = source.relative_to(release / 'Desktop')
        if relative.as_posix() in OMIT:
            continue
        target = app / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    (app / 'src/personal').mkdir()
    storage = (ROOT / 'src/personal/storage.mjs').read_text()
    begin = storage.index('// Windows mode bits')
    end = storage.index('function checkOwner(', begin)
    native = """function checkWindows(path, kind) {
  const launcher = resolve(import.meta.dirname, '../../../企业乙投放工作台.exe');
  const result = spawnSync(launcher, ['--private-storage', kind, resolve(path)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1024, timeout: 60000
  });
  if (result.error || result.status !== 0 || result.stdout !== 'private') throw unsafe();
}

"""
    storage = storage[:begin] + native + storage[end:]
    opening = '  const fd = openSync(filename, flags | constants.O_NOFOLLOW'
    if storage.count(opening) != 1:
        raise ValueError('请重新核对私有文件创建逻辑')
    storage = storage.replace(opening, """  if (windows && !existing && (flags & constants.O_CREAT)) {
    checkWindows(filename, 'new-file');
    flags &= ~(constants.O_CREAT | constants.O_EXCL);
  }
""" + opening)
    storage += "\nexport function reserveWindowsFile(path) { checkWindows(path, 'new-file'); }\n"
    (app / 'src/personal/storage.mjs').write_text(storage)
    shutil.copyfile(HERE / 'launcher.mjs', app / 'scripts/orgbravo-windows.mjs')
    shutil.copyfile(HERE / 'import-device.mjs', app / 'scripts/orgbravo-win-import.mjs')
    subprocess.run(['node', '--input-type=module', '-e',
                    "import {adaptBrowser} from './browser-compat.mjs'; await adaptBrowser(process.argv[1])",
                    str(app)], cwd=HERE, check=True)
    path = app / 'src/orgbravo/client.mjs'
    content = path.read_text()
    begin = content.index('          <section><h3>在 macOS')
    end = content.index('\n        </div>', begin)
    content = content[:begin] + '''          <section><h3>在 Windows 上导入</h3><p>退出工作台，双击「企业乙投放工作台.exe」，选择管理员为本机签发的 <code>client.json</code>。</p></section>''' + content[end:]
    path.write_text(content)
    help_page = app / 'src/orgbravo/web/maintenance.js'
    content = help_page.read_text().replace('在电脑上运行「导入企业乙设备.command」，选择 client.json，再运行「打开投放看板.command」。',
                                            '完整解压后双击「企业乙投放工作台.exe」，首次启动选择自己的 client.json。')
    content = content.replace('共享登录由原登录端管理。', '本版使用当前 Windows 用户的个人 GPT 登录。')
    profile_help = '浏览器核对需要安装 ego-browser，并在设备配置中指定本机已授权的浏览器档案。更改配置后重启工作台。'
    if content.count(profile_help) != 1:
        raise ValueError('请核对 Windows 浏览器档案设置指引')
    content = content.replace(profile_help, r'只读核对需安装 ego-browser.exe 并加入 PATH。退出工作台后，在解压目录打开 PowerShell，'
                              r'运行「.\\企业乙投放工作台.exe --bind-profile "档案编号"」，将档案编号替换为本机已授权的企业乙档案编号。'
                              r'解绑请运行「.\\企业乙投放工作台.exe --unbind-profile」。重新打开工作台后生效，无需修改 client.json。')
    help_page.write_text(content)
    page = app / 'src/orgbravo/web/index.html'
    title = f'<title>企业乙 {DISPLAY_VERSION} 投放工作台</title>'
    content = page.read_text()
    if content.count(title) != 1:
        raise ValueError('工作台网页版本与 Windows 构建不符')
    page.write_text(content.replace(title, f'<title>企业乙 {DISPLAY_VERSION} 投放工作台 · Windows</title>'))
    if any('.command' in file.read_text() for file in (path, help_page)):
        raise ValueError('Windows 用户指引未适配')


def executable(work, output, go):
    source = (ROOT / 'deploy/standalone-launcher/windows.go').read_text()
    banner = ('fmt.Println("AI-Ocean 1.01 正在启动本机看板…")\n'
              '\tfmt.Println("退出请按 Ctrl+C。关闭程序会停止本机托管，已开启的广告仍会投放。")')
    for original, new in [
        ('"unsafe"', '"unsafe"\n\n\t"golang.org/x/sys/windows"'),
        ('syscall.EscapeArg(node) + " " + syscall.EscapeArg(entry)',
         'windows.ComposeCommandLine(append([]string{node, entry}, os.Args[1:]...))'),
        (banner, 'if len(os.Args) == 1 {\n\t\t' + banner.replace('\n', '\n\t') + '\n\t}'),
        ('if err != nil || code != 0 {', 'if len(os.Args) == 1 && (err != nil || code != 0) {'),
        ('AI-Ocean 1.01', TITLE),
        ('"src", "standalone", "client.mjs"', '"scripts", "orgbravo-windows.mjs"'),
        ('supervise(filepath.Dir(executable))', 'supervise(filepath.Join(filepath.Dir(executable), "app"))'),
        ('os.Setenv("AI_OCEAN_STANDALONE", "1")', 'os.Unsetenv("AI_OCEAN_STANDALONE")'),
        ('func main() {', 'func main() {\n\tif len(os.Args)>1 && os.Args[1]=="--private-storage" { storageCommand() }'),
    ]:
        if original not in source:
            raise ValueError('启动器已变更，请重新核对 ' + original)
        source = source.replace(original, new)
    main = work / 'launcher.go'
    main.write_text(source)
    shutil.copyfile(HERE / 'private_windows.go', work / 'private_windows.go')
    toolchain = go.parent.parent
    vendor = toolchain / 'src/cmd/vendor'
    package = 'golang.org/x/sys'
    release = next(line for line in (vendor / 'modules.txt').read_text().splitlines() if line.startswith('# ' + package + ' v'))
    (work / 'go.mod').write_text('module launcher\n\ngo 1.25\n\nrequire ' + release[2:] + '\n')
    shutil.copytree(vendor / package / 'windows', work / 'vendor' / package / 'windows')
    (work / 'vendor/modules.txt').write_text(release + '\n## explicit; go 1.25.0\n' + package + '/windows\n')
    shutil.copyfile(vendor / package / 'LICENSE', output.parent / 'app/runtime/LICENSE')
    env = dict(os.environ, GOOS='windows', GOARCH='amd64', CGO_ENABLED='0', GOENV='off', GOTOOLCHAIN='local',
               GOPROXY='off', GOWORK='off', GOTELEMETRY='off', GOCACHE=os.environ.get('GOCACHE', str(work / 'go-cache')))
    subprocess.run([str(go), 'build', '-mod=vendor', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=',
                    '-o', str(output), '.'], cwd=work, check=True, env=env)


def build(args):
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='td-win-', dir=args.output.parent) as folder:
        work = Path(folder).resolve()
        root = work / TITLE
        app = root / 'app'
        runtime = app / 'runtime/win-x64'
        runtime.mkdir(parents=True)
        install_runtime(args.runtime, runtime)
        desktop(app, args.desktop, work / 'release')
        executable(work, root / '企业乙投放工作台.exe', args.go.resolve())
        info = json.loads(subprocess.check_output(['node', 'scripts/orgbravo-windows.mjs', '--version'], cwd=app))
        mcp = subprocess.check_output(['node', 'scripts/orgbravo-mcp.mjs', '--version'], cwd=app, text=True).strip()
        if info['build'] != VERSION or info['protocol'] != '2.0' or mcp != VERSION:
            raise ValueError('Windows 启动器、MCP 构建号或协议不匹配')
        archive = work / 'bundle.zip'
        with ZipFile(archive, 'w', compression=ZIP_DEFLATED) as out:
            for path in sorted(p for p in root.rglob('*') if p.is_file()):
                if path.suffix.lower() not in {'.exe', '.mjs', '.js', '.html', '.css', '.md'} and path.name != 'LICENSE':
                    raise ValueError(f'交付目录出现预期之外的文件 {path}')
                out.write(path, path.relative_to(work))
        with ZipFile(archive) as out:
            if out.testzip() is not None:
                raise ValueError('Windows 压缩包校验失败')
        with args.output.open('xb') as target, archive.open('rb') as src:
            shutil.copyfileobj(src, target)
        print(sha256(archive.read_bytes()).hexdigest(), args.output.name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--desktop', type=Path, help='可选，逐文件核对本次发布的 Desktop ZIP')
    parser.add_argument('--runtime', type=Path, required=True, help='Node.js 24.24.0 win-x64 或已发布的 2.2.1 R2、2.3.0、2.4.0、2.5.0、2.6.0、2.6.1、2.8.0、3.1.0、3.2.0 Windows 原始 ZIP')
    parser.add_argument('--go', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    build(parser.parse_args())
