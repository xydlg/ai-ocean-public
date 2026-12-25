import argparse
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import clients
from clients import require


def configure(work, node):
    require(sys.version_info >= (3, 12), '请使用 Python 3.12 或更高版本')
    require(node, '请安装 Node.js 24.24 或使用 --node 指定可执行文件')
    node = Path(node).resolve(strict=True)
    os.environ.clear()
    os.environ.update(PATH=os.pathsep.join([str(node.parent), os.defpath]), HOME=str(work),
                      CFFIXED_USER_HOME=str(work), TMPDIR=str(work), LC_ALL='en_US.UTF-8')
    command = shutil.which('node')
    require(command and node.samefile(command), '请指定名为 node 的可执行文件')
    version = clients.execute(work, node, '--version')
    require(re.fullmatch(r'v24\.24\.\d+', version), f'需使用 Node.js 24.24，当前为 {version}')
    clients.NODE = node


def generate(work):
    original = clients.snapshot(work / 'source')
    result = work / 'result'
    for company in clients.COMPANIES:
        clients.generate_desktops(work, company)
        for platform, relative in ((clients.MAC, clients.MAC_DESKTOP), (clients.WINDOWS, 'stage/app')):
            destination = result / company / platform / 'Desktop'
            destination.parent.mkdir(parents=True)
            (work / company / platform / relative).rename(destination)
    current = {file.relative_to(clients.SOURCE).as_posix(): clients.sha(file) for file in clients.inputs()}
    require(current == original, '构建期间源码已变化，请重新构建')
    files = clients.inventory(result)
    sums = ''.join(f'{digest}  {name}\n' for name, digest in files.items())
    (result / 'SHA256SUMS.txt').write_text(sums, encoding='utf-8', newline='\n')
    return result


def verify(expected, actual):
    require(not actual.is_symlink() and actual.is_dir(), f'目录缺失或为链接 {actual}')
    names = {path.name for path in expected.iterdir()}
    differences = names ^ {path.name for path in actual.iterdir()}
    require(not differences, f'{actual} 目录清单不符 {sorted(differences)}')
    for name in sorted(names):
        source, target = expected / name, actual / name
        if source.is_dir():
            verify(source, target)
            continue
        info = target.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f'文件类型或链接异常 {target}')
        require(stat.S_IMODE(info.st_mode) == stat.S_IMODE(source.stat().st_mode), f'文件权限不符 {target}')
        require(clients.sha(target) == clients.sha(source), f'文件内容不符 {target}')


def main():
    parser = argparse.ArgumentParser(description='离线生成或从源码复核四套 Desktop 目录，不含原生启动器、签名和运行时。')
    parser.add_argument('action', choices=['build', 'verify'])
    parser.add_argument('output', type=Path, help='build 使用新目录，verify 使用已有目录')
    parser.add_argument('--node', type=Path, default=shutil.which('node'), help='Node.js 24.24 可执行文件，默认从 PATH 查找')
    args = parser.parse_args()
    require(args.output.name not in ('', '..') and not args.output.is_symlink(), '请指定非链接目录')
    output = args.output.resolve()
    for name in ('core', 'profiles', 'tools', *clients.COMPANIES):
        require(not output.is_relative_to(clients.SOURCE / name), '输出目录不能位于构建源码内')
    creating = args.action == 'build'
    os.umask(0o077)
    if creating:
        require(not output.exists(), '构建目录已存在，请使用新目录')
        output.parent.mkdir(exist_ok=True, parents=True)
    else:
        require(output.is_dir(), '找不到待复核的构建目录')
    with TemporaryDirectory(prefix='.desktop-', dir=output.parent if creating else None) as tmp:
        work = Path(tmp).resolve()
        configure(work, args.node)
        result = generate(work)
        if creating:
            require(not output.exists() and not output.is_symlink(), '构建目录已被占用')
            result.rename(output)
        else:
            verify(result, output)
        print('构建完成' if creating else '复核通过', output)
        print('SHA256SUMS.txt 的 SHA-256', clients.sha(output / 'SHA256SUMS.txt'))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f'操作失败，{error}')
