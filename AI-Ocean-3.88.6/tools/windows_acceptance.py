import argparse
from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import platform
import runpy
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

RELEASE = runpy.run_path(str(Path(__file__).resolve().parent / 'clients/clients.py'))
SOURCE = RELEASE['SOURCE']
BUILD = RELEASE['BUILD']
BASELINES = RELEASE['BASELINES']
NODE_SHA = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'


def historical(directory, company, build):
    manifest = (directory / 'SHA256SUMS.txt').read_bytes()
    if sha256(manifest).hexdigest() != BASELINES[build][1]:
        raise ValueError(f'{build} 原始交付清单摘要不符')
    name = f"{RELEASE['COMPANIES'][company]}投放工作台-{build}-Windows-x64.zip"
    files = {path: digest for digest, path in (line.split('  ') for line in manifest.decode().splitlines())}
    return directory / name, files[name]


def extract(folder, company, build, package, expected):
    raw = package.read_bytes()
    if sha256(raw).hexdigest() != expected:
        raise ValueError(f'{build} Windows ZIP 摘要不符')
    root = RELEASE['package_root'](company, RELEASE['WINDOWS'], build)
    with ZipFile(BytesIO(raw)) as archive:
        RELEASE['check_file_list'](archive, root)
        archive.extractall(folder)
    app = folder / root / 'app'
    if sha256((app / 'runtime/win-x64/node.exe').read_bytes()).hexdigest() != NODE_SHA:
        raise ValueError(f'{build} Windows x64 运行时摘要不符')
    print(company, build, expected, flush=True)
    return app


def main():
    parser = argparse.ArgumentParser(description='核验两版原始 Windows x64 交付包，并运行新装、迁移、中断恢复及回退验收。')
    parser.add_argument('--company', choices=RELEASE['COMPANIES'], required=True)
    parser.add_argument('--original', type=Path, default=BASELINES['3.88.0'][0], help='3.88.0 原始交付目录，含 SHA256SUMS.txt')
    parser.add_argument('--previous', type=Path, default=BASELINES['3.88.5'][0], help='3.88.5 原始交付目录，含 SHA256SUMS.txt')
    parser.add_argument('--candidate', type=Path, help=f'{BUILD} Windows x64 ZIP')
    parser.add_argument('--sha256', help='候选 ZIP 的已核准 SHA-256')
    parser.add_argument('--baseline-only', action='store_true', help='仅验收 3.88.0 升级至 3.88.5')
    parser.add_argument('--compat', type=Path, metavar='NODE', help='在非 Windows 系统用本地 Node 执行兼容性测试，未验证原生 EXE 和 ACL')
    args = parser.parse_args()
    if args.compat and os.name == 'nt':
        parser.error('Windows 必须使用原生验收')
    if not args.compat and (os.name != 'nt' or platform.machine().lower() not in {'amd64', 'x86_64', 'x64'}):
        parser.error('原生验收必须使用 Windows x64。仅检查兼容性时请显式提供 --compat NODE')
    if args.baseline_only and (args.candidate or args.sha256):
        parser.error('--baseline-only 不接受候选包')
    if not args.baseline_only and not (args.candidate and args.sha256):
        parser.error('请同时指定 --candidate 和 --sha256')
    company = args.company
    project = SOURCE / company
    entry = project / f'deploy/{company}-v2/windows/acceptance.mjs'
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('AI_OCEAN_', 'NODE_'))}
    with TemporaryDirectory(prefix='投放 升级-') as work:
        folder = Path(work).resolve()
        apps = {}
        if not args.baseline_only:
            apps[BUILD] = extract(folder, company, BUILD, args.candidate, args.sha256)
        for build, directory in [('3.88.0', args.original), ('3.88.5', args.previous)]:
            apps[build] = extract(folder, company, build, *historical(directory, company, build))
        cases = [('3.88.0', '3.88.5')]
        if not args.baseline_only:
            cases.extend([(None, BUILD), ('3.88.0', BUILD), ('3.88.5', BUILD)])
        for old, target in cases:
            print(company, old or '新装', '→', target, flush=True)
            app = apps[target]
            node = args.compat.resolve() if args.compat else app / 'runtime/win-x64/node.exe'
            command = [node, entry, app, project]
            if old:
                command.append(apps[old])
            if not args.compat:
                command.append('--require-native')
            if target == '3.88.5':
                command.append('--baseline')
            subprocess.run(command, cwd=folder, env=env, stdin=subprocess.DEVNULL, check=True)
        mode = '仅兼容性通过，未验证 Windows x64 原生 EXE 和 ACL' if args.compat else 'Windows x64 原生验收通过'
        print(company, mode, len(cases), '项', flush=True)


if __name__ == '__main__':
    main()
