import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

sys.dont_write_bytecode = True
from resources import windows_resources

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
OUTPUTS = ROOT.parents[1] / 'outputs'
NAME = '企业甲投放工作台'
VERSION = re.search(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$",
                    (ROOT / 'src/orgalpha/version.mjs').read_text(), re.M)[1]
DISPLAY_VERSION = VERSION.rsplit('.', 1)[0]
WORK = OUTPUTS / (DISPLAY_VERSION + '-dev/orgalpha/release/windows')
TITLE = f'{NAME} {VERSION}'
ARCHIVE = f'Orgalpha-{VERSION}-Windows-x64.zip'
NODE_OFFICIAL = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
NODE_ORGALPHA_27 = '3a3e5874863aeeec6ff390f8da957775dced1d9ed7fd3671bd15abd2ad99d37f'
NODE_ORGALPHA_28 = '3864db44e1337d4edd14acca55e1522367cb0ae2b718475cdb91e04684df0a14'
NODE_ORGALPHA_31 = '8925c7abb7b0cc90f182cc4d9960d20e4ef633b75ff377a8f70668d186b440d4'
NODE_ORGALPHA_32 = '1f81974e06832d382c4135f983dd3d7f9a4ddff8266aa373501036655d9f3cf2'
RUNTIME = OUTPUTS / 'AI投放-3.2.0-四个客户端/企业甲投放工作台-3.2.0-Windows-x64.zip'
GO = Path(os.environ.get('ORGALPHA_BUILD_GO', Path.home() / '.local/share/ai-ocean/releases/desktop-build-go1.27.5/go/bin/go'))
NODE = OUTPUTS / '2.2-dev/node24/bin/node'
OMIT = {'scripts/orgalpha-import.mjs', 'scripts/orgalpha-upgrade.mjs', 'scripts/orgalpha-restore-knowledge.mjs',
        'scripts/orgalpha-release-launch.mjs', '导入企业甲设备.command', '打开投放看板.command'}
INVALID = re.compile(r'企业乙|orgbravo|(?<!\d)(?!(?:9007199254740991|9223372036854775807)(?!\d))[1-9]\d{14,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|'
                     r'''\b(?:token|tokenHash|access_token|refresh_token|client_secret|password|api_key)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']''', re.I)


def digest_of(path):
    digest = sha256()
    with path.open('rb') as file:
        for block in iter(lambda: file.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def extract_runtime(source, runtime):
    digest = digest_of(source)
    prefixes = {NODE_OFFICIAL: 'node-v24.24.0-win-x64/', NODE_ORGALPHA_27: '企业甲投放工作台 2.7.0/app/runtime/win-x64/',
                NODE_ORGALPHA_28: '企业甲投放工作台 2.8.0/app/runtime/win-x64/',
                NODE_ORGALPHA_31: '企业甲投放工作台 3.1.0/app/runtime/win-x64/',
                NODE_ORGALPHA_32: '企业甲投放工作台 3.2.0/app/runtime/win-x64/'}
    if digest not in prefixes:
        raise ValueError('Windows Node.js 运行时摘要与发布记录不符')
    expected = {
        'node.exe': '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e',
        'LICENSE': '64baf6633cdbe45fcb8c0cabcb9c278b325b1ff1f828b51481d4e4e2b4c8c7c6'
    }
    with ZipFile(source) as archive:
        for name, checksum in expected.items():
            target = runtime / name
            with archive.open(prefixes[digest] + name) as original, target.open('xb') as output:
                shutil.copyfileobj(original, output, 1024 * 1024)
            if digest_of(target) != checksum:
                raise ValueError(f'Windows 运行时文件摘要不符 {name}')


def desktop_files(source, manifest):
    if source.is_dir():
        for path in source.rglob('*'):
            if path.is_symlink() or not path.is_dir() and path.relative_to(source).as_posix() not in manifest:
                raise ValueError(f'Desktop 中有清单外文件或链接 {path.name}')
        for name in sorted(manifest - OMIT):
            path = source / name
            if path.resolve() != path or not path.is_file() or path.stat().st_size > 2 * 1024 * 1024:
                raise ValueError(f'Desktop 文件缺失、过大或为链接 {name}')
            yield name, path.read_bytes()
        return
    with ZipFile(source) as archive:
        entries = {}
        for item in archive.infolist():
            if item.is_dir():
                continue
            name = item.filename.removeprefix('Desktop/')
            if name == item.filename or name in entries or name not in manifest or item.file_size > 2 * 1024 * 1024 or \
                    stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError(f'Desktop 压缩包包含异常文件 {item.filename}')
            entries[name] = item
        missing = manifest - OMIT - entries.keys()
        if missing:
            raise ValueError('Desktop 压缩包缺失 ' + ', '.join(sorted(missing)))
        for name in sorted(manifest - OMIT):
            yield name, archive.read(entries[name])


def windows_text(name, data):
    text = data.decode('utf8').replace('\r\n', '\n')
    if not text or '\0' in text or INVALID.search(text):
        raise ValueError(f'出现非企业甲文件、二进制或疑似凭据 {name}')
    text = text.replace('AI_OCEAN_PUBLIC_20_CONFIG', 'AI_OCEAN_ORGALPHA_20_CONFIG')
    if name == 'src/orgalpha/client.mjs':
        text = re.sub(r'<title>首次连接[^<]*</title>', f'<title>首次连接 · {NAME} {DISPLAY_VERSION} · Windows</title>', text)
        if f'企业甲 <span>{DISPLAY_VERSION}</span>' not in text:
            raise ValueError('首次连接页版本与 Windows 构建不一致')
        text = re.sub(r'<section><h3>领取设备配置</h3>.*?\n        </div>', '''<section><h3>在 Windows 上导入</h3>
            <p>请向企业甲管理员领取本机专用的 <code>client.json</code>。完整解压压缩包，双击「企业甲投放工作台.exe」，在窗口中选择该文件。</p>
            <p>导入成功后将自动打开浏览器。查看投放数据无需登录 GPT。</p></section>
        </div>''', text, flags=re.S)
    if name == 'src/orgalpha/web/maintenance.js':
        text = re.sub(r'[^\n\'"]*导入企业甲设备\.command[^\n\'"]*',
                      '完整解压后双击「企业甲投放工作台.exe」，首次启动选择企业甲管理员为本机签发的 client.json。', text)
        text = text.replace('共享登录由原登录端管理。', '本版使用当前 Windows 用户的个人 GPT 登录。')
        text = text.replace('浏览器核对需要安装 ego-browser，并在设备配置中指定本机已授权的浏览器档案。更改配置后重启工作台。',
                            '浏览器核对需安装 ego-browser.exe 并加入 PATH。退出工作台后，在解压目录运行「企业甲投放工作台.exe --bind-profile 档案编号」，绑定企业甲专用档案。')
    if name == 'src/orgalpha/web/index.html':
        title = f'<title>{NAME} · {DISPLAY_VERSION}</title>'
        if text.count(title) != 1 or f'企业甲 <span>{DISPLAY_VERSION}</span>' not in text:
            raise ValueError('工作台页面版本与 Windows 构建不一致')
        text = text.replace(title, f'<title>企业甲 {DISPLAY_VERSION} 投放工作台 · Windows</title>')
    if name in {'src/orgalpha/client.mjs', 'src/orgalpha/web/maintenance.js'} and '.command' in text:
        raise ValueError(f'Windows 用户指引未适配 {name}')
    return text


def desktop(app, source, approved_digest, node, env):
    work = app.parent.parent
    if approved_digest and (not source or not source.is_file() or digest_of(source) != approved_digest):
        raise ValueError('请核对企业甲 Desktop ZIP 文件和指定的 SHA-256 摘要')
    reference = work / 'Desktop'
    subprocess.run([node, '--input-type=module', '-e', """
import {readSources, desktopFiles, writeRelease} from './scripts/orgalpha-release-files.mjs';
await writeRelease(process.argv[1], await desktopFiles(await readSources([])));
""", reference], cwd=ROOT, env=env, check=True)
    manifest = {path.relative_to(reference).as_posix() for path in reference.rglob('*') if path.is_file()}
    for name, data in desktop_files(source or reference, manifest):
        if source and not approved_digest and data != (reference / name).read_bytes():
            raise ValueError(f'Desktop 与当前企业甲发布源文件不一致 {name}')
        target = app / name
        if not target.is_relative_to(app) or '..' in target.parts or target.suffix not in {'.mjs', '.js', '.html', '.css', '.md'}:
            raise ValueError(f'Windows 清单异常 {name}')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(windows_text(name, data).encode('utf8'))
    (app / 'src/personal').mkdir(exist_ok=True)
    for original, name in [('storage.mjs', 'src/personal/storage.mjs'), ('launcher.mjs', 'scripts/orgalpha-windows.mjs'),
                           ('import-device.mjs', 'scripts/orgalpha-win-import.mjs')]:
        shutil.copyfile(HERE / original, app / name)
    subprocess.run([node, '--input-type=module', '-e',
                    "import {adaptBrowser} from './browser-compat.mjs'; await adaptBrowser(process.argv[1])",
                    str(app)], cwd=HERE, check=True, env=env)


def executable(work, output, go, env):
    vendor = go.parent.parent / 'src/cmd/vendor'
    package = 'golang.org/x/sys'
    release = '# golang.org/x/sys v0.45.0'
    if release not in (vendor / 'modules.txt').read_text().splitlines():
        raise ValueError('请使用带 x/sys v0.45.0 的 Go 1.27.5 工具链')
    for name in ['launcher_windows.go', 'private_windows.go']:
        shutil.copyfile(HERE / name, work / name)
    (work / 'orgalpha_windows_amd64.syso').write_bytes(windows_resources((HERE / 'orgalpha.ico').read_bytes(), NAME, VERSION))
    (work / 'go.mod').write_text('module orgalpha/launcher\n\ngo 1.25\n\nrequire ' + release[2:] + '\n')
    shutil.copytree(vendor / package / 'windows', work / 'vendor' / package / 'windows')
    (work / 'vendor/modules.txt').write_text(release + '\n## explicit; go 1.25.0\n' + package + '/windows\n')
    shutil.copyfile(vendor / package / 'LICENSE', output.parent / 'app/runtime/LICENSE')
    build_env = dict(env, GOOS='windows', GOARCH='amd64', CGO_ENABLED='0', GOENV='off', GOTOOLCHAIN='local',
                     GOWORK='off', GOPROXY='off', GOCACHE=str(work / 'go-cache'), GOTELEMETRY='off')
    subprocess.run([go, 'build', '-mod=vendor', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid= -X main.version=' + VERSION,
                    '-o', str(output), '.'], cwd=work, check=True, env=build_env)


def verify(app, node, env):
    def run(*args):
        return subprocess.check_output([node, *args], cwd=app, env=env, text=True).strip()

    check = json.loads(run('scripts/orgalpha-windows.mjs', '--version'))
    if check['company'] != 'orgalpha' or check['build'] != VERSION or check['protocol'] != '2.0' or check['port'] != 4329:
        raise ValueError('企业甲版本、协议或端口不匹配')
    if run('scripts/orgalpha-mcp.mjs', '--version') != VERSION:
        raise ValueError('MCP 版本不匹配')
    run('--input-type=module', '-e', """
import assert from 'node:assert/strict';
import {clientRoot, productionCenter, readClientConfig} from './src/orgalpha/client-config.mjs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import './src/orgalpha/desktop-browser.mjs';
assert.equal(productionCenter, 'https://center.example.invalid/orgalpha/v2/');
assert.equal(clientRoot(), join(homedir(), '.local/share/ai-ocean-public/orgalpha/2.0'));
assert.equal(readClientConfig().token, undefined);
""")


def build(args):
    output = args.output.resolve()
    if output.is_dir():
        output /= ARCHIVE
    if output.exists():
        raise FileExistsError(f'输出已存在，请指定新文件 {output}')
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='build-', dir=output.parent) as folder:
        work = Path(folder)
        root = work / TITLE
        app = root / 'app'
        runtime = app / 'runtime/win-x64'
        runtime.mkdir(parents=True)
        (work / 'tmp').mkdir()
        env = dict(PATH=os.environ['PATH'], HOME=folder, TMPDIR=str(work / 'tmp'), LANG='en_US.UTF-8')
        node = args.node.resolve()
        desktop(app, args.desktop.resolve() if args.desktop else None, args.desktop_sha256, node, env)
        verify(app, node, env)
        extract_runtime(args.runtime, runtime)
        executable(work, root / (NAME + '.exe'), args.go.resolve(), env)
        archive = work / 'bundle.zip'
        with ZipFile(archive, 'w') as out:
            for path in sorted(p for p in root.rglob('*') if p.is_file()):
                item = ZipInfo(path.relative_to(work).as_posix(), (2026, 12, 17, 0, 0, 0))
                item.create_system = 3
                item.external_attr = (0o100755 if path.suffix == '.exe' else 0o100644) << 16
                item.compress_type = ZIP_DEFLATED
                with path.open('rb') as source, out.open(item, 'w') as target:
                    shutil.copyfileobj(source, target, 1024 * 1024)
        with ZipFile(archive) as out:
            if out.testzip() is not None:
                raise ValueError('Windows 压缩包校验失败')
        with output.open('xb') as target, archive.open('rb') as src:
            shutil.copyfileobj(src, target)
        print(digest_of(archive), output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='打包企业甲投放工作台 Windows x64 版')
    parser.add_argument('--desktop', type=Path, help='企业甲 Desktop 目录或带 Desktop/ 前缀的 ZIP')
    parser.add_argument('--desktop-sha256', help='指定已核准的企业甲 Desktop ZIP 摘要，默认逐文件与当前发布源比对')
    parser.add_argument('--runtime', type=Path, default=RUNTIME, help='官方 Node.js 24.24.0 win-x64 或企业甲 2.7.0、2.8.0、3.1.0、3.2.0 正式版 Windows ZIP')
    parser.add_argument('--go', type=Path, default=GO)
    parser.add_argument('--node', type=Path, default=NODE if NODE.is_file() else shutil.which('node'))
    parser.add_argument('--output', '--out', type=Path, default=WORK / ARCHIVE)
    argv = sys.argv[1:]
    if len(argv) >= 2 and not argv[0].startswith('-') and not argv[1].startswith('-'):
        argv = ['--desktop', argv[0], '--output', argv[1], *argv[2:]]
    build(parser.parse_args(argv))
