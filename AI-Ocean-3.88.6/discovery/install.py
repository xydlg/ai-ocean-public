import pwd
import hashlib
import json
import os
from pathlib import Path

CENTERS = {'orgalpha': 'ai-orgalpha', 'orgbravo': 'oe-q-orgbravo'}
import re
import subprocess
import sys

root = Path('/opt/ai-ocean-discovery')
base = Path('/var/lib/ai-ocean-discovery')
units = Path('/etc/systemd/system')
names = ('ai-ocean-discovery.service', 'ai-ocean-discovery.timer')
assets = ('official.mjs', 'sync.py', *names)


def check(value):
    if not value:
        raise ValueError('unsafe path or unmanaged release')


def run(*args, **opts):
    return subprocess.run(args, timeout=60, check=True, **opts)


def folder(path, mode, gid=0):
    if not path.exists():
        path.mkdir(mode=mode)
        path.chmod(mode)
        os.chown(path, 0, gid)
    info = path.lstat()
    check(path.resolve() == path and path.is_dir() and info.st_uid == 0 and info.st_gid == gid
          and info.st_mode & 0o777 == mode)


def swap(path, dest):
    link = path.with_name(path.name + '.staged')
    check(not link.is_symlink() and not link.exists())
    link.symlink_to(dest)
    os.replace(link, path)


def install():
    folder(root, 0o755)
    for name in names:
        target = units / name
        check(not os.path.lexists(target) or target.is_symlink() and os.readlink(target) == str(root / 'current' / name))
    current = root / 'current'
    if os.path.lexists(current):
        check(current.is_symlink() and current.resolve().parent == root
              and re.fullmatch('r-[a-f0-9]{24}', current.resolve().name))
    folder(base, 0o700)
    if not (base / 'budget.json').exists():
        check(not list(base.glob('*.json')))
        (base / 'budget.json').write_text('{"calls":[]}')
    for tenant in ('orgbravo', 'orgalpha'):
        folder(Path(str(base) + '-' + tenant), 0o750, pwd.getpwnam(CENTERS[tenant]).pw_gid)
    here = Path(__file__).resolve().parent
    data = {name: (here / name).read_bytes() for name in assets}
    folder_hash = hashlib.sha256(b'\0'.join(data.values())).hexdigest()[:24]
    directory = root / ('r-' + folder_hash)
    folder(directory, 0o755)
    for name, content in data.items():
        file = directory / name
        if not file.exists():
            with file.open('xb') as f:
                f.write(content)
            file.chmod(0o644)
        check(file.resolve() == file and file.read_bytes() == content and file.stat().st_uid == 0 and not file.stat().st_mode & 0o022)
    run('/opt/oceanengine-core/runtime/bin/node','--check',str(directory / 'official.mjs'))
    run('/usr/bin/python3', '-IB', str(directory / 'sync.py'), 'directory')
    for tenant in ('orgalpha', 'orgbravo'):
        file = Path(str(base) + '-' + tenant) / 'catalog.json'
        content = json.loads(file.read_bytes())
        check(content['tenant'] == tenant and len(content['accounts']) > 0)
        run('runuser','-u',CENTERS[tenant],'--','test','-r',str(file))
        other = 'orgalpha' if tenant == 'orgbravo' else 'orgbravo'
        check(subprocess.run(['runuser','-u',CENTERS[other],'--','test','-r',str(file)]).returncode == 1)
    run('systemd-analyze', 'verify', *(str(directory / name) for name in names))
    if current.exists() and current.resolve() != directory:
        swap(root / 'previous', current.resolve())
    swap(current, directory)
    for name in names:
        if not (units / name).exists():
            (units / name).symlink_to(current / name)
    run('systemctl', 'daemon-reload')
    print('Staged', directory.name)


if __name__ == '__main__':
    check(os.geteuid() == 0 and len(sys.argv) == 1)
    os.umask(0o077)
    install()
