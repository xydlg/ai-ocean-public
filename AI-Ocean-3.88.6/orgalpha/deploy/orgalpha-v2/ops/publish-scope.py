from pathlib import Path
import os
import subprocess
import sys
import tempfile
import time

PUBLISHER = '/opt/oceanengine-core/company-current/deploy/scope.py'
SHARED = Path('/var/lib/oceanengine-query/scope/accounts.json')
TARGET = Path('/run/oe-scope-orgalpha/accounts.json')
DATABASE = Path('/var/lib/ads-daily/reports.sqlite3')
PRIVATE_VIEW = Path('/tmp/reports.sqlite3')


def revision(path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def idle_database():
    before = revision(DATABASE.parent), revision(DATABASE)
    for suffix in ('-wal', '-shm', '-journal'):
        try:
            Path(str(DATABASE) + suffix).lstat()
            return None
        except FileNotFoundError:
            pass
    if not DATABASE.samefile(PRIVATE_VIEW):
        raise RuntimeError('Invalid private database mount')
    return before


def publish():
    # SQLite 可能需要在空闲的 WAL 数据库旁创建辅助文件。仅在没有日志且源文件稳定时使用私有目录。
    state = idle_database()
    source = PRIVATE_VIEW if state else DATABASE
    with tempfile.TemporaryDirectory(dir=TARGET.parent) as folder:
        output = Path(folder) / 'accounts.json'
        subprocess.run([sys.executable, '-IB', PUBLISHER, '--db', str(source), '--output', str(output)],
                       check=True, timeout=9)
        if state and idle_database() != state:
            raise RuntimeError('Roster changed during read')
        os.replace(output, TARGET)


if __name__ == '__main__':
    if time.time_ns() - SHARED.stat().st_mtime_ns >= 45_000_000_000 or not TARGET.exists():
        publish()
