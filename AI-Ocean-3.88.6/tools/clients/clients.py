import argparse
import hashlib
import json
import os
import re
import runpy
import shutil
import stat
import subprocess
import sys
import unicodedata
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_STORED


BASE = Path(__file__).resolve().parent
SOURCE = BASE.parents[1]
OUTPUTS = Path(os.environ.get('AI_OCEAN_OUTPUTS', SOURCE.parent / 'outputs')).resolve()
NODE = OUTPUTS / '2.2-dev/node24/bin/node'
GO = Path(os.environ.get('DESKTOP_GO', ''))
PY = [sys.executable, '-IB']
PREVIOUS = '3.88.0'
PREVIOUS_SUMS = 'b24156014a976d36ef20870d5b9cb5d4825acfd1c182b49ef3f92bc3b132af72'
PREVIOUS_DIR = OUTPUTS / 'control388/pack/release' / f'AI投放-{PREVIOUS}-四个客户端'
BASELINES = {
    PREVIOUS: (PREVIOUS_DIR, PREVIOUS_SUMS),
    '3.88.5': (OUTPUTS / 'pressure3885/clients/release/AI投放-3.88.5-四个客户端',
                '9ea573017e946a5179f5cebd93bc5838c39f4e106c7e6199decb77a425d6953a'),
}
version = runpy.run_path(str(SOURCE / 'tools/compose.py'))['release_build']
BUILD = version(SOURCE / 'core/src/company/version.mjs')
CENTER_BUILD = version(SOURCE / 'core/src/company/center-version.mjs')
DISPLAY = BUILD.rsplit('.', 1)[0]

BUNDLE = f'AI投放-{BUILD}-四个客户端'
COMPANIES = {'orgbravo': '企业乙', 'orgalpha': '企业甲'}
MAC, WINDOWS = 'macOS-arm64', 'Windows-x64'
MAC_DESKTOP = 'Contents/Resources/Desktop'
RUNTIMES = {
    'orgbravo': '96c88753951c5b21de2be058940efce07e28154bcffef20e2947d79c9d94301f',
    'orgalpha': '1f81974e06832d382c4135f983dd3d7f9a4ddff8266aa373501036655d9f3cf2',
}


def require(condition, problem):
    if not condition:
        raise ValueError(problem)


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inventory(root):
    return {p.relative_to(root).as_posix(): sha(p) for p in sorted(root.rglob('*')) if p.is_file()}


def runtime(co):
    return OUTPUTS / 'AI投放-3.2.0-四个客户端' / f'{COMPANIES[co]}投放工作台-3.2.0-Windows-x64.zip'


def execute(folder, *cmd):
    return subprocess.run(cmd, cwd=folder, check=True, text=True, stdout=subprocess.PIPE,
                          stdin=subprocess.DEVNULL, timeout=720).stdout.strip()


def source_files(src):
    ignore = shutil.ignore_patterns('.*', '__pycache__', 'node_modules', '*.sqlite*',
                                   '*.pem', '*.key', '*.p12', 'client.json', 'production')
    names = os.listdir(src)
    excluded = ignore(src, names)
    for name in sorted(set(names) - excluded):
        path = src / name
        require(not path.is_symlink(), f'源码包含链接 {path}')
        if path.is_dir():
            yield from source_files(path)
        else:
            yield path


def inputs():
    paths = ['core', 'tools/compose.py', 'profiles/generated.json', 'orgalpha/tools/inputs.json',
             'orgalpha/tools/pack.py', 'orgbravo/deploy/standalone-launcher/windows.go']
    for co, name in COMPANIES.items():
        paths.append(f'profiles/{co}.json')
        paths.extend(f'{co}/{part}' for part in ('src', 'scripts', 'skills', 'support', '打开投放看板.command',
                     f'导入{name}设备.command', f'deploy/{co}-v2/mac', f'deploy/{co}-v2/windows',
                     f'deploy/{co}-v2/ops/verify-state.py'))
    for rel in paths:
        src = SOURCE / rel
        require(src.resolve() == src and src.exists(), f'源码路径无效 {src}')
        for path in source_files(src) if src.is_dir() else (src,):
            entry = path.lstat()
            require(stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1 and not entry.st_mode & 0o022,
                    f'源文件类型、链接或权限异常 {path}')
            yield path


def snapshot(target):
    for src in inputs():
        dest = target / src.relative_to(SOURCE)
        dest.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(src, dest, follow_symlinks=False)
    require(not any(p.is_symlink() for p in target.rglob('*')), '源码副本包含链接')
    original = inventory(target)
    execute(target, *PY, 'tools/compose.py')
    print(execute(target, *PY, 'tools/compose.py', '--check'), flush=True)
    return original


def versions(desktop, co, platform, build):
    launcher = 'release-launch' if platform == MAC else 'windows'
    info = json.loads(execute(desktop, NODE, f'scripts/{co}-{launcher}.mjs', '--version'))
    require((info['build'], info['protocol']) == (build, '2.0'), f'{co} 启动器构建号或协议不一致')
    if platform == MAC:
        require(info['version'] == build.rsplit('.', 1)[0], f'{co} Mac 展示版本不一致')
    require(execute(desktop, NODE, f'scripts/{co}-mcp.mjs', '--version') == build, f'{co} MCP 构建号不一致')
    if build == BUILD:
        source = desktop / 'src' / co
        html = (source / 'web/index.html').read_text()
        name = COMPANIES[co]
        title = f'{name} {DISPLAY} 投放工作台'
        if platform == WINDOWS:
            title += ' · Windows'
        elif co == 'orgalpha':
            title = f'{name}投放工作台 · {DISPLAY}'
        require(re.findall('<title>([^<]+)</title>', html) == [title]
                and html.count(f'{name} <span>{DISPLAY}</span>') == 1, f'{co} {platform} 页面展示版本不一致')
        page = (source / 'web/app.js').read_text()
        require(html.count('id="gpt-reauthorize"') == 1
                and 'gpt-reauthorize' in page and 'addAccount' in page
                and 'addAccount' in (source / 'client.mjs').read_text(), f'{co} {platform} 缺少 GPT 重新授权入口')


def generate_desktops(work, co):
    project = work / 'source' / co
    ref = work / co
    mac, win = ref / MAC / MAC_DESKTOP, ref / WINDOWS / 'stage/app'
    mac.parent.mkdir(parents=True)
    plist = execute(project, NODE, BASE / 'desktop.mjs', co, BUILD, CENTER_BUILD, PREVIOUS, mac)
    (ref / MAC / 'Contents/Info.plist').write_text(plist + '\n')
    win.mkdir(parents=True)
    builder = project / 'deploy' / f'{co}-v2/windows'
    sys.path.insert(0, str(builder))
    try:
        desktop = runpy.run_path(str(builder / 'build.py'))['desktop']
        if co == 'orgbravo':
            desktop(win, None, win.parent / 'release')
        else:
            execute(project, *PY, 'tools/pack.py', ref / 'dd', 'Desktop')
            desktop(win, ref / 'dd/Desktop', None, str(NODE), os.environ.copy())
    finally:
        sys.path.pop(0)
    for file in ('expert-audit.mjs', 'expert-call.mjs', 'expert-reference.mjs', 'expert-scope.mjs',
                 'growth-authorization.mjs', 'growth-risk.mjs', 'room-modes.mjs', 'client-config.mjs',
                 'control-evidence.mjs', 'control-capacity.mjs', 'control-queue.mjs', 'managed-limits.mjs', 'managed-observation.mjs',
                 'managed-policy.mjs', 'room-managed.mjs', 'room-plan.mjs', 'creation-client-policy.mjs',
                 'creation-client.mjs', 'managed.mjs', 'learning.mjs', 'knowledge-backup.mjs', 'knowledge-sync.mjs',
                 'version.mjs', 'web/app.js', 'web/desk.js', 'web/desk.css', 'web/learning.js', 'web/learning.css'):
        relative = Path('src') / co / file
        require(sha(mac / relative) == sha(win / relative), f'平台代码不一致 {relative}')
    for platform, desktop_root in ((MAC, mac), (WINDOWS, win)):
        versions(desktop_root, co, platform, BUILD)
        print(co, platform, BUILD, len(inventory(desktop_root)), '个客户端文件通过校验', flush=True)


def isolate(work):
    os.environ.clear()
    os.environ.update(PATH=f'{NODE.parent}:/usr/bin:/bin:/usr/sbin:/sbin', HOME=str(work), PACK_OUTPUT=str(work.parent),
                      CFFIXED_USER_HOME=str(work), TMPDIR=str(work), LC_ALL='en_US.UTF-8',
                      PYTHONDONTWRITEBYTECODE='1', GOMAXPROCS='2', GOENV='off',
                      GOTOOLCHAIN='local', GOPROXY='off', GOTELEMETRY='off')
    require(sha(NODE) == '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37',
            'Mac Node.js 24.24.0 摘要不一致')
    require(execute(work, GO, 'version').startswith('go version go1.27.5 '), 'Go 版本不一致')


def prepare(work):
    src = work / 'source'
    original = snapshot(src)
    for co in COMPANIES:
        require(sha(runtime(co)) == RUNTIMES[co], f'{co} Windows 运行时源包不一致')
        generate_desktops(work, co)
    require(original == {p.relative_to(SOURCE).as_posix(): sha(p) for p in inputs()},
            '生成客户端期间构建源文件发生变化，请重新构建')
    return hashlib.sha256(json.dumps(inventory(src), sort_keys=True).encode()).hexdigest()


def swift_cache(work):
    cache = work / 'swift-cache'
    if not cache.exists():
        cache.mkdir(mode=0o700)
        for p in (OUTPUTS / '3.82-dev/swift-cache').glob('*.swiftmodule'):
            if (p.resolve() == p and p.is_file() and p.stat().st_uid == os.getuid()
                    and not p.stat().st_mode & 0o022 and not p.with_suffix('.swiftmodule.lock').is_symlink()):
                shutil.copyfile(p, cache / p.name)
    return cache


def mac_builder(project, co):
    original = project / 'scripts' / f'{co}-mac-build.mjs'
    probe = subprocess.run(['/usr/bin/swiftc', '--version'], cwd=project, env=dict(os.environ, TMPDIR='./'),
                           text=True, capture_output=True, timeout=30)
    if probe.returncode == 0:
        return original
    require('permissionDenied' in probe.stdout + probe.stderr, 'Swift 工具链预检失败')
    # 默认驱动尝试在沙箱外创建临时目录。只在私有构建副本调整驱动参数。
    source = original.read_text()
    call = "run(work, '/usr/bin/swiftc', ['-swift-version', '6'"
    require(source.count(call) == 1, 'Swift 编译命令已变更')
    isolated = original.with_name(f'{co}-offline-mac-build.mjs')
    with isolated.open('x') as out:
        out.write(source.replace(call, call.replace("['-swift-version'", "['-disallow-use-new-driver', '-swift-version'")))
    print(co, '使用 Swift 6 自带的兼容驱动，临时文件限定在构建目录内', flush=True)
    return isolated


def make_archive(work, co, platform, target):
    print('开始构建', co, platform, BUILD, flush=True)
    project = work / 'source' / co
    ref = work / co
    dd = ['--desktop', ref / 'dd/Desktop'] if co == 'orgalpha' else []
    name = f'{co.title()}-{BUILD}-{platform}.zip'
    if platform == MAC:
        out = ref / 'mac-build'
        log = execute(project, NODE, mac_builder(project, co), *dd, '--version', BUILD,
                      '--out', out, '--module-cache', swift_cache(work))
        (out / name).rename(target)
        shutil.rmtree(out)
    else:
        node = ['--node', NODE] if co == 'orgalpha' else []
        log = execute(project, sys.executable, '-EsB', f'deploy/{co}-v2/windows/build.py', *dd, *node, '--runtime', runtime(co),
                      '--go', GO, '--output', ref / name)
        (ref / name).rename(target)
    require(sha(target) in log, f'打包程序输出的摘要与文件不一致 {target.name}')
    print(log, flush=True)
    return log


def check_file_list(archive, root_name):
    files = set()
    directories = set()
    paths = set()
    for item in archive.infolist():
        path = Path(item.filename)
        name = item.filename.removesuffix('/')
        key = unicodedata.normalize('NFC', name).casefold()
        mode = item.external_attr >> 16
        require(name and name == path.as_posix() and item.orig_filename == item.filename
                and path.parts[0] == root_name and not any(p.startswith('.') or p.endswith(('.', ' ')) for p in path.parts)
                and '\\' not in name and ':' not in name and key not in paths
                and (stat.S_ISDIR(mode) if item.is_dir() else stat.S_ISREG(mode))
                and not mode & 0o7022, f'归档路径或权限错误 {name}')
        paths.add(key)
        if item.is_dir():
            directories.add(path)
            continue
        require(path.name not in {'client.json', 'expert-catalog.mjs', 'server-config.mjs'}
                and path.suffix not in {'.sqlite', '.key', '.pem', '.p12'}, f'客户端禁止分发 {name}')
        files.add(path.relative_to(root_name).as_posix())
    require(files and len(paths) <= 2048 and sum(f.file_size for f in archive.infolist()) <= 256 * 1024**2,
            '归档体积或文件数异常')
    require(directories <= {parent for file in files for parent in (Path(root_name) / file).parents},
            '归档含清单外空目录')
    require(archive.testzip() is None, 'ZIP 校验失败')
    return files


def verify_exe(path, co, build):
    binary = path.read_bytes()
    offset = int.from_bytes(binary[0x3c:0x40], 'little')
    optional = offset + 24
    require(binary[:2] == b'MZ' and binary[offset:offset + 6] == b'PE\0\0\x64\x86'
            and binary[optional:optional + 2] == b'\x0b\x02',
            f'Windows x64 格式错误 {path.name}')
    certificates = optional + 112 + 4 * 8
    auth_offset = int.from_bytes(binary[certificates:certificates + 4], 'little')
    auth_size = int.from_bytes(binary[certificates + 4:certificates + 8], 'little')
    if not build:
        require(auth_offset > 0 and auth_size > 0 and auth_offset + auth_size == len(binary),
                'Windows Node.js 运行时证书表与已核验版本不符')
        return
    require(auth_offset == auth_size == 0, f'Windows 启动器出现未预期的签名数据 {path.name}')
    require(build.encode() in binary, f'启动器缺少构建号 {path.name}')
    metadata = json.loads(execute(path.parent, GO, 'version', '-m', '-json', path))
    module = 'launcher' if co == 'orgbravo' else 'orgalpha/launcher'
    settings = {item['Key']: item['Value'] for item in metadata['Settings']}
    require(metadata['GoVersion'] == 'go1.27.5' and metadata['Path'] == module
            and metadata['Deps'] == [{'Path': 'golang.org/x/sys', 'Version': 'v0.45.0'}]
            and settings['GOOS'] == 'windows' and settings['GOARCH'] == 'amd64'
            and settings['CGO_ENABLED'] == '0' and settings['-trimpath'] == 'true',
            f'Windows 启动器构建信息不匹配 {path.name}')


def check_mac(work, co, app, digest):
    project = work / 'source' / co
    inspect = f"import {{inspect}} from './scripts/{co}-upgrade.mjs'; console.log(JSON.stringify(inspect(process.argv[1])))"
    info = json.loads(execute(project, NODE, '--input-type=module', '-e', inspect, app))
    require(info['build'] == BUILD and info['sha256'] == digest and info['team'] == '',
            f'{co} 本地签名、构建号或应用摘要异常')
    if co == 'orgalpha':
        require(info['updateMode'] == 'manual', '企业甲手动更新模式异常')
    print(co, 'Mac 应用本地签名、Node.js 开发者签名及目录摘要通过校验', flush=True)


def check_startup(work, co, app):
    binary = app / 'Contents/MacOS' / co.title()
    with TemporaryDirectory(dir=work) as home:
        env = dict(os.environ, HOME=home, CFFIXED_USER_HOME=home, TMPDIR=home)
        result = subprocess.run([binary, '--check'], cwd=home, env=env, text=True,
                                capture_output=True, stdin=subprocess.DEVNULL, check=True, timeout=45)
        require(result.stdout.strip() == f'本机尚未配置{COMPANIES[co]}设备。', f'{co} 空白目录启动检查异常')
        print(co, 'Mac 空白目录启动检查通过', flush=True)


def package_root(co, platform, build):
    title = COMPANIES[co] + '投放工作台'
    return title + ' ' + (build.rsplit('.', 1)[0] + '.app' if platform == MAC else build)


def previous_archives(build, directory, manifest_sha):
    sums = directory / 'SHA256SUMS.txt'
    require(sums.resolve() == sums and sums.is_file() and sha(sums) == manifest_sha,
            f'{build} 升级基准包校验清单不符')
    files = {}
    lines = []
    for platform in (MAC, WINDOWS):
        for co, title in COMPANIES.items():
            previous = directory / f'{title}投放工作台-{build}-{platform}.zip'
            require(previous.resolve() == previous and previous.is_file(), f'升级基准包路径无效 {previous}')
            digest = sha(previous)
            lines.append(f'{digest}  {previous.name}')
            files[co, platform] = (previous, digest)
    require(sums.read_text().splitlines() == lines, f'{build} 四端升级基准包摘要异常')
    return files


def verify_delta(co, platform, files, prior, build):
    prefix = MAC_DESKTOP if platform == MAC else 'app'
    additions = {prefix + '/src/orgalpha/report-hold.mjs'} if co == 'orgalpha' and build == PREVIOUS else set()
    extra = json.loads((BASE / 'additions.json').read_text())[co]
    additions.update(prefix + '/src/' + co + '/' + name for name in extra)
    require(files - prior == additions and prior <= files, f'{co} {platform} 升级文件清单异常 {files ^ prior}')
    if co == 'orgalpha':
        require(sha(SOURCE / 'orgalpha/src/orgalpha/report-hold.mjs') == 'b42ae21d3c31fb47041bb34fac7e66ded02a8e2abb4b7678e65111c55800961e', '企业甲报表保护模块与 3.88.4 发布版不一致')


def verify_upgrade(work, co, platform, app, digest, files, desktop, baseline, build):
    previous, checksum = baseline
    require(sha(previous) == checksum, f'{co} {platform} 升级基准包已变化')
    root = package_root(co, platform, build)
    with TemporaryDirectory(dir=work) as old:
        with ZipFile(previous) as archive:
            prior = check_file_list(archive, root)
            verify_delta(co, platform, files, prior, build)
            if platform == MAC:
                execute(work, '/usr/bin/ditto', '-x', '-k', previous, old)
            else:
                archive.extractall(old)
        current = Path(old) / root
        versions(current / desktop, co, platform, build)
        if platform == WINDOWS:
            verify_exe(current / f'{COMPANIES[co]}投放工作台.exe', co, build)
            for name in ('LICENSE', 'win-x64/node.exe', 'win-x64/LICENSE'):
                path = Path('app/runtime') / name
                require(sha(current / path) == sha(app / path), f'{co} Windows 运行时变更 {name}')
        print(execute(work, NODE, BASE / 'upgrade.mjs', co, build, BUILD, current, app,
                      desktop, digest if platform == MAC else ''), flush=True)


def package_contents(work, co, platform):
    title = COMPANIES[co] + '投放工作台'
    mac = platform == MAC
    desktop = MAC_DESKTOP if mac else 'app'
    expected = inventory(work / co / platform / (desktop if mac else 'stage/app'))
    files = {desktop + '/' + name for name in expected}
    if mac:
        files.update({'Contents/' + name for name in ('Info.plist', 'Helpers/node', '_CodeSignature/CodeResources',
                      'Resources/LICENSE', 'MacOS/' + co.title(), 'Resources/' + co.title() + '.icns')})
    else:
        files.update({title + '.exe', 'app/runtime/LICENSE', 'app/runtime/win-x64/node.exe',
                      'app/runtime/win-x64/LICENSE'})
    if co == 'orgalpha':
        require(expected['src/orgalpha/report-hold.mjs'] == 'b42ae21d3c31fb47041bb34fac7e66ded02a8e2abb4b7678e65111c55800961e', '报表保护模块不匹配')
    return desktop, expected, files


def check_manifest(work, baseline, build):
    for (co, platform), (previous, _) in baseline.items():
        _, _, files = package_contents(work, co, platform)
        with ZipFile(previous) as archive:
            prior = check_file_list(archive, package_root(co, platform, build))
        verify_delta(co, platform, files, prior, build)
        print(co, platform, len(files), '个分发文件与', build, '升级清单核对通过', flush=True)


def verify_archive(work, co, platform, package, digest, stage, baseline):
    title = COMPANIES[co] + '投放工作台'
    mac = platform == MAC
    root = package_root(co, platform, BUILD)
    desktop, expected, files = package_contents(work, co, platform)
    with TemporaryDirectory(dir=work) as folder:
        app = Path(folder) / root
        with ZipFile(package) as archive:
            actual = check_file_list(archive, root)
            require(actual == files, f'{package.name} 清单差异 {actual ^ files}')
            if mac:
                execute(work, '/usr/bin/ditto', '-x', '-k', package, folder)
            else:
                archive.extractall(folder)
        for name, checksum in expected.items():
            require(sha(app / desktop / name) == checksum, f'{co} 客户端内容不一致 {name}')
        if mac:
            check_mac(work, co, app, digest)
            check_startup(work, co, app)
        else:
            native = app / 'app/runtime/win-x64/node.exe'
            verify_exe(app / (title + '.exe'), co, BUILD)
            verify_exe(native, co, None)
            require(sha(native) == '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e',
                    'Windows Node.js 摘要异常')
            print(co, 'Windows 启动器构建信息与运行时摘要通过校验，启动器未做 Authenticode 签名', flush=True)
        versions(app / desktop, co, platform, BUILD)
        for build, prior in baseline.items():
            verify_upgrade(work, co, platform, app, digest, files, desktop, prior[co, platform], build)
        if mac and stage:
            app.rename(stage / root)
    return dict(sha256=sha(package), bytes=package.stat().st_size, files=len(files))


def make_bundle(folder, packages, creating):
    out = folder / BUNDLE
    archive = folder / (BUNDLE + '.zip')
    sums = out / 'SHA256SUMS.txt'
    expected = ''.join(value['sha256'] + '  ' + name + '\n' for name, value in packages.items())
    entries = {f'{BUNDLE}/{name}': value['sha256'] for name, value in packages.items()}
    if creating:
        sums.write_text(expected)
        with ZipFile(archive, 'x', ZIP_STORED) as z:
            for path in sorted(out.iterdir()):
                z.write(path, f'{BUNDLE}/{path.name}')
    require(sums.read_text() == expected, 'SHA256SUMS.txt 不一致')
    entries[f'{BUNDLE}/{sums.name}'] = sha(sums)
    require({p.name for p in out.iterdir()} == {*packages, sums.name}, '交付目录包含清单外文件')
    with ZipFile(archive) as z:
        require(sorted(z.namelist()) == sorted(entries), '合包的文件清单不一致')
        for name, checksum in entries.items():
            with z.open(name) as member:
                require(hashlib.file_digest(member, 'sha256').hexdigest() == checksum, f'合包校验失败 {name}')
    return sha(archive)


def clients(work, folder, source_hash, creating, keep_apps, baseline):
    out = folder / BUNDLE
    stage = folder / 'stage' if creating and keep_apps else None
    receipts = folder / 'packages.json'
    digests = folder / 'digests.json'
    if creating:
        out.mkdir(parents=True)
        if stage:
            stage.mkdir()
        app_hashes = {}
    else:
        previous = json.loads(receipts.read_text())
        require(previous['sourceSha256'] == source_hash, '当前源码与本次打包版本不同')
        app_hashes = json.loads(digests.read_text())
        require(set(app_hashes) == set(COMPANIES), '两家应用摘要清单不完整')
        if keep_apps or (folder / 'stage').exists():
            apps = folder / 'stage'
            require(apps.resolve() == apps and apps.is_dir()
                    and {p.name for p in apps.iterdir()} == {package_root(co, MAC, BUILD) for co in COMPANIES},
                    '两家 Mac 应用暂存目录不完整')
    packages = {}
    for platform in (MAC, WINDOWS):
        for co, title in COMPANIES.items():
            target = out / f'{title}投放工作台-{BUILD}-{platform}.zip'
            if creating:
                log = make_archive(work, co, platform, target)
                if platform == MAC:
                    app_name = package_root(co, platform, BUILD)
                    match = re.search('^' + re.escape(app_name) + r'\s+SHA-256 ([a-f0-9]{64})$', log, re.M)
                    require(match, f'未找到 {co} 应用摘要')
                    app_hashes[co] = match[1]
            else:
                require(previous['packages'][target.name]['sha256'] == sha(target), f'归档摘要变化 {target.name}')
            result = verify_archive(work, co, platform, target, app_hashes[co], stage, baseline)
            if not creating and platform == MAC and (folder / 'stage').exists():
                check_mac(work, co, folder / 'stage' / package_root(co, platform, BUILD), app_hashes[co])
            packages[target.name] = result
            print(target.name, result, flush=True)
    report = dict(build=BUILD, centerBuild=CENTER_BUILD, sourceSha256=source_hash, packages=packages, apps=app_hashes,
                  previousBuild=max(BASELINES), previousSumsSha256=BASELINES[max(BASELINES)][1], protocol='2.0',
                  upgradeSumsSha256={k: v[1] for k, v in BASELINES.items()},
                  bundleSha256=make_bundle(folder, packages, creating))
    if creating:
        receipts.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        digests.write_text(json.dumps(app_hashes, indent=2) + '\n')
    else:
        require(report == previous, '打包记录与复核结果不一致')
    print('四端合包 SHA-256', report['bundleSha256'], flush=True)


def main():
    parser = argparse.ArgumentParser(prog='run.sh', description=f'在私有副本中生成或复核 {BUILD} 四端内部手动升级包',
                                     epilog='run.sh release 依次执行 build --stage 和 verify，保留两款 Mac 应用。')
    parser.add_argument('action', choices=['check', 'build', 'verify'])
    parser.add_argument('output',type=Path)
    parser.add_argument('--name', default='release', help='pack 下的单次构建目录名')
    parser.add_argument('--stage', action='store_true', help='构建后保留两个已检验的 Mac 应用')
    parser.add_argument('--previous-sums', default=PREVIOUS_SUMS,
                        help=f'{PREVIOUS} 正式包 SHA256SUMS.txt 的 SHA-256，默认使用已核验摘要')
    args = parser.parse_args()
    require(re.fullmatch(r'[a-zA-Z0-9][\w.-]{0,63}', args.name), '构建目录名无效')
    folder = args.output / args.name
    require(not folder.is_symlink(), '目标不能是链接')
    require(not args.stage or args.action == 'build', '--stage 仅用于 build')
    require(Path.home() == args.output.resolve(strict=True) == args.output and GO.is_absolute(), '请使用同目录 run.sh 在离线沙箱内执行')
    require(args.previous_sums == PREVIOUS_SUMS, f'摘要与 {PREVIOUS} 正式包校验清单不符')
    if args.action == 'build':
        require(not folder.exists(), '请用 --name 指定新目录，已有包不会被覆盖')
    if args.action == 'verify':
        require(folder.is_dir(), '找不到待复核构建目录')
    os.umask(0o077)
    with TemporaryDirectory(dir=args.output, prefix='.build-') as tmp:
        work = Path(tmp)
        isolate(work)
        baseline = {build: previous_archives(build, *source) for build, source in BASELINES.items()}
        fingerprint = prepare(work)
        print('构建源 SHA-256', fingerprint, flush=True)
        if args.action == 'check':
            for build, prior in baseline.items():
                check_manifest(work, prior, build)
            return
        creating = args.action == 'build'
        run = work / 'result' if creating else folder
        clients(work, run, fingerprint, creating, args.stage or args.name == 'release', baseline)
        if creating:
            require(not folder.exists(), '构建目录已被占用')
            run.rename(folder)
        print(folder / (BUNDLE + '.zip'))


if __name__ == '__main__':
    main()
