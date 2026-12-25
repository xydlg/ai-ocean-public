import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unicodedata

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
from compose import CORE, ROOT, PROFILES, release_build
from recovery import BASE, PRIOR, HEX, Invalid, require, save, sha, staging, sync, private, now

OUTPUTS = Path(os.environ.get('AI_OCEAN_OUTPUTS', ROOT.parent / 'outputs')).resolve()
BUILD = release_build(CORE / 'src/company/version.mjs')
OLD = '3.88.5'
CLIENTS = {
    '3.88.4': ('control3884', 'a969f2d947aad1dcd1ba88313809828560ef9625676ead657f0e8eae95454a96'),
    OLD: ('pressure3885', 'a394e0f0d62b615b920a020bb2a5afeef5217bf538a491ea1050afb7b2cbb65c'),
}
TITLES = dict(orgbravo='企业乙', orgalpha='企业甲')


def plain(path):
    info = path.lstat()
    require(path.resolve(strict=True) == path and stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and not info.st_mode & 0o022, '发行文件或链接异常')
    return path


def read(path):
    return json.loads(plain(path).read_bytes())


def digest(items):
    return hashlib.sha256(''.join(n + '\0' + h + '\n' for n,h in sorted(items.items())).encode()).hexdigest()


def inventory(folder):
    rows = {}
    for file in folder.rglob('*'):
        require(not file.is_symlink(), '发行目录有链接')
        if not file.is_dir():
            rows[file.relative_to(folder).as_posix()] = sha(plain(file))
    return rows


def unpack(package, dest):
    items = {}
    with tarfile.open(plain(package)) as tar:
        for member in tar:
            name = member.name
            path = Path(name)
            require(member.isreg() and path.as_posix() == name and not path.is_absolute()
                    and not any(part.startswith('.') for part in path.parts) and '\\' not in name and ':' not in name
                    and member.size <= 8 * 1024**2 and name not in items and not member.mode & 0o7022,
                    '服务包文件清单异常')
            file = dest / name
            file.parent.mkdir(parents=True, exist_ok=True)
            with file.open('xb') as out:
                shutil.copyfileobj(tar.extractfile(member), out)
                os.fchmod(out.fileno(), 0o644)
            items[name] = sha(file)
    return items


def version(root, tenant):
    entry = root / f'src/{tenant}/server.mjs'
    unit = root / f'deploy/{tenant}-v2/ai-ocean-{tenant}-v2.service'
    service = plain(unit).read_text()
    expected = f'/etc/ai-ocean-{tenant}-v2/project-policy.json'
    for action, flag in [('ExecStartPre','--check-config'), ('ExecStart','--config')]:
        lines = [line for line in service.splitlines() if line.startswith(action + '=')]
        require(len(lines) == 1 and lines[0].endswith(f'/bin/node src/{tenant}/server.mjs {flag} {expected}'),
                '生产包须以已发布的项目策略启动')
    require('正式中心须使用已发布的项目策略' in entry.read_text()
            and '中心未启用广告创建' in entry.read_text(), '生产覆盖规则缺失')
    return json.loads(subprocess.check_output(['node', plain(entry), '--version'], timeout=45))


def center(package, tenant, build, dest):
    items = unpack(package, dest)
    info = version(dest, tenant)
    require(info == dict(version=build.rsplit('.', 1)[0], build=build, protocol='2.0'), '服务版本或协议不符')
    return dict(**info, digest=digest(items), files=len(items), packageSha256=sha(package),
                policy='project-policy.json', creation=False, writeAccess='requiresAuthorization')


def supervisors(clients, dest):
    dest.mkdir()
    records = {}
    routes = {build: (OUTPUTS / folder / 'clients/release/packages.json', expected)
              for build, (folder, expected) in CLIENTS.items()}
    routes[BUILD] = (clients / 'packages.json', None)
    for build, (path, expected) in routes.items():
        manifest = read(path)
        require((not expected or sha(path) == expected) and manifest['build'] == manifest['centerBuild'] == build
                and manifest['protocol'] == '2.0' and set(manifest['apps']) == set(PROFILES)
                and all(HEX.fullmatch(value) for value in manifest['apps'].values()), '监督应用发行清单异常')
        if build == BUILD:
            pack = runpy.run_path(str(TOOLS / 'clients/clients.py'))
            source = {p.relative_to(ROOT).as_posix(): sha(p) for p in pack['inputs']()}
            source_sha = hashlib.sha256(json.dumps(source, sort_keys=True).encode()).hexdigest()
            require(manifest['sourceSha256'] == source_sha, '客户端构建源与当前源码不一致')
            folder = clients / f'AI投放-{build}-四个客户端'
            names = {f'{label}投放工作台-{build}-{platform}.zip' for label in TITLES.values()
                     for platform in ('macOS-arm64', 'Windows-x64')}
            require(names == set(manifest['packages']) and manifest['previousBuild'] == OLD
                    and manifest['upgradeSumsSha256'] == {k:v[1] for k,v in pack['BASELINES'].items()}
                    and manifest['previousSumsSha256'] == manifest['upgradeSumsSha256'][OLD],
                    '四端升级清单缺失')
            sums = ''.join(item['sha256'] + '  ' + name + '\n' for name, item in manifest['packages'].items())
            require(plain(folder / 'SHA256SUMS.txt').read_text() == sums and
                    sha(plain(clients / (folder.name + '.zip'))) == manifest['bundleSha256'], '四端合包或摘要清单不符')
            for name, item in manifest['packages'].items():
                package = plain(folder / name)
                require(sha(package) == item['sha256'] and item['bytes'] == package.stat().st_size, '客户端 ZIP 摘要异常')
        copy = dest / (build + '.json')
        shutil.copyfile(path, copy)
        records[build] = sha(copy)
    shutil.copyfile(TOOLS / 'clients/supervise.mjs', dest / 'supervise.mjs')
    return dict(adapter=sha(dest / 'supervise.mjs'), manifests=records, sourceSha256=source_sha)


def gateway(package, folder):
    files = unpack(package, folder)
    del files['SHA256SUMS']
    checksums = ''.join(f'{h}  {n}\n' for n,h in sorted(files.items()))
    require((folder / 'SHA256SUMS').read_text() == checksums, '网关包清单与内容不一致')
    entries = {}
    for tenant, selected in [('orgbravo','api/control-server.mjs'), ('orgalpha','gateway/src/orgalpha/read-service.mjs')]:
        matches = [name for name in files if name in (selected, 'core/' + selected)]
        require(len(matches) == 1, '统一发行包缺少企业控制网关入口')
        entries[tenant] = matches[0]
    marker = read(folder / 'control-build.json')
    require(marker == dict(build=BUILD, entries=list(entries.values())), '网关构建号或入口顺序不符')
    return dict(sha256=sha(package), tree=digest(files), files=len(files), entries=entries)


def prepare(args):
    with staging(args.directory) as dest:
        plan = dict(build=BUILD, previous=OLD, protocol='2.0', order=list(PROFILES), centers={},
                    generated=len(read(ROOT / 'profiles/generated.json')),
                    generatedManifestSha256=sha(ROOT / 'profiles/generated.json'), rules=sha(ROOT / 'profiles/production/center.json'),
                    supervisors=supervisors(args.clients, dest / 'clients'), gateway=gateway(args.gateway, dest / 'gateway'))
        with tempfile.TemporaryDirectory(dir=dest) as temporary:
            rebuilt = Path(temporary)
            subprocess.run([sys.executable, '-B', TOOLS / 'center.py', rebuilt], check=True, stdout=sys.stderr)
            for tenant in PROFILES:
                base = dest / tenant
                releases = base / 'releases'
                releases.mkdir(parents=True)
                old = BASE / f's-{tenant}-center.tgz'
                new = args.centers / tenant / 'center.tgz'
                require(sha(plain(old)) == PRIOR[tenant], '基准中心包已改变')
                require(sha(plain(new)) == sha(rebuilt / tenant / 'center.tgz'), '复建中心包摘要与候选不符')
                result = {}
                for build, path in [(OLD,old), (BUILD,new)]:
                    record = center(path, tenant, build, releases / 'candidate')
                    (releases / 'candidate').rename(releases / record['digest'])
                    result[build] = record
                plan['centers'][tenant] = result
                target = result[OLD]['digest']
                (base / 'current').symlink_to('releases/' + target)
        save(dest / 'release.json', plan)
    return dict(manifestSha256=sha(args.directory / 'release.json'), **plan)


def supervise(root, tenant, manifests, apps):
    folder = root / 'clients'
    app = apps / f'{TITLES[tenant]}投放工作台 3.88.app'
    require(app.resolve(strict=True) == app, '监督应用路径异常')
    data = plain(app / f'Contents/Resources/Desktop/src/{tenant}/version.mjs').read_text()
    builds = re.findall(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$", data, re.M)
    require(len(builds) == 1 and builds[0] in manifests['manifests'], '监督应用构建号未登记')
    build = builds[0]
    receipt = folder / (build + '.json')
    require(sha(plain(receipt)) == manifests['manifests'][build], '监督清单摘要不匹配')
    expected = read(receipt)['apps'][tenant]
    computed = hashlib.sha256()
    def visit(directory):
        for child in sorted(directory.iterdir()):
            require(not child.name.startswith('.') and not child.is_symlink(), '监督应用包含隐藏文件或链接')
            if child.is_dir():
                visit(child)
                continue
            name = unicodedata.normalize('NFC', child.relative_to(app).as_posix())
            value = name + '\0' + str(child.stat().st_mode & 0o111) + '\0' + sha(plain(child)) + '\n'
            computed.update(value.encode())
    visit(app)
    require(computed.hexdigest() == expected, '监督应用摘要不匹配')
    adapter = plain(folder / 'supervise.mjs')
    require(sha(adapter) == manifests['adapter'], '适配器摘要不匹配')
    process = subprocess.run(['node', adapter, tenant, app, expected, build], capture_output=True, timeout=90)
    require(not process.returncode, '监督端签名、运行身份或空闲检查未通过')
    status = json.loads(process.stdout)
    require(status['tenant'] == tenant and status['build'] == build and status['installed'] == status['idleVerified'],
            '监督端身份不符')
    return status


def verify(root, expected):
    manifest = root / 'release.json'
    require(sha(plain(manifest)) == expected, '请核对已签收的发布清单摘要')
    plan = read(manifest)
    require(plan['build'] == BUILD and plan['previous'] == OLD and plan['order'] == list(PROFILES)
            and plan['protocol'] == '2.0', '发行版本不符')
    for build, checksum in plan['supervisors']['manifests'].items():
        require(sha(plain(root / 'clients' / (build + '.json'))) == checksum, '监督清单已改变')
    require(sha(plain(root / 'clients/supervise.mjs')) == plan['supervisors']['adapter'], '监督程序已改变')
    files = inventory(root / 'gateway')
    del files['SHA256SUMS']
    require(digest(files) == plan['gateway']['tree'] and
            (root / 'gateway/SHA256SUMS').read_text() == ''.join(f'{h}  {n}\n' for n,h in sorted(files.items())),
            '网关发行内容已改变')
    active = []
    for tenant in PROFILES:
        base = root / tenant
        for build in (OLD, BUILD):
            center_id = plan['centers'][tenant][build]['digest']
            require(digest(inventory(base / 'releases' / center_id)) == center_id, '中心摘要已改变')
        pointer = os.readlink(base / 'current')
        require(pointer in {'releases/' + item['digest'] for item in plan['centers'][tenant].values()}, '当前中心指针异常')
        active.append(pointer == 'releases/' + plan['centers'][tenant][BUILD]['digest'])
    require(active == sorted(active, reverse=True), '双中心发行次序不符')
    return plan, sum(active)


@contextmanager
def locked(folder):
    private(folder)
    fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def switch(args):
    root = args.directory
    with locked(root):
        plan, position = verify(root, args.sha256)
        output = dict(phase=position, manifestSha256=args.sha256, mode='offline', writesEnabled=False)
        if args.action == 'verify':
            return output
        if args.action in ('apply', 'rollback'):
            require(position == PROFILES.index(args.tenant) + int(args.action == 'rollback'),
                    '切换次序不符，回退须按相反次序执行')
        tenants = PROFILES if args.action == 'post' else (args.tenant,)
        statuses = [supervise(root, tenant, plan['supervisors'], args.supervisors) for tenant in tenants]
        output.update(supervisors=statuses)
        if args.action == 'post':
            require(position in (0,len(PROFILES)), '尚未完成双中心切换')
            return output
        reverse = args.action == 'rollback'
        target = OLD if reverse else BUILD
        base = root / args.tenant
        record = plan['centers'][args.tenant][target]
        path = base / 'releases' / record['digest']
        require(version(path, args.tenant)['build'] == target, '目标服务版本变化')
        require((plan,position) == verify(root, args.sha256), '切换前发行内容变化')
        temp = base / f'.current-{os.getpid()}-{now()}'
        temp.symlink_to('releases/' + record['digest'])
        os.replace(temp, base / 'current')
        sync(base)
        output.update(phase=position + (-1 if reverse else 1), tenant=args.tenant, target=target, center=record['digest'])
        return output


def main():
    parser = argparse.ArgumentParser(description='核验双中心、网关、四端及监督机清单，仅切换隔离发布目录中的候选程序。')
    verbs = parser.add_subparsers(required=True, dest='action')
    for name in ('prepare','verify','apply','rollback','post'):
        action = verbs.add_parser(name)
        action.add_argument('--directory', type=Path, required=True)
        if name == 'prepare':
            for key in ('clients','centers','gateway'):
                action.add_argument('--' + key, type=Path, required=True)
        else:
            action.add_argument('--sha256', required=True)
            if name != 'verify':
                action.add_argument('--supervisors', type=Path, required=True)
            if name in ('apply', 'rollback'):
                action.add_argument('--tenant', choices=PROFILES, required=True)
    args = parser.parse_args()
    for name, path in vars(args).items():
        if isinstance(path, Path):
            setattr(args, name, path.absolute())
    return prepare(args) if args.action == 'prepare' else switch(args)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps(dict(error=str(error) if isinstance(error, Invalid) else type(error).__name__),
                         ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
