import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import time


def check(valid):
    if not valid:
        raise ValueError('核验不一致')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def compare(co, payload):
    database = Path(f'/var/lib/ai-ocean-{co}-v2/{co}-v2.sqlite')
    journal = Path(str(database) + '-journal')

    def stamp():
        check(not Path(str(database) + '-wal').exists())
        if journal.exists():
            with journal.open('rb') as source:
                check(not any(source.read(8)))
        info = database.stat()
        return info.st_ino, info.st_mtime_ns, info.st_size

    before = stamp()
    db = sqlite3.connect(database.as_uri() + '?mode=ro&immutable=1', uri=True, timeout=0)
    try:
        db.executescript('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;')
        version, rows, published = db.execute(
            'SELECT version,entries,published FROM td_expert_release ORDER BY seq DESC LIMIT 1').fetchone()
    finally:
        db.close()
    check(stamp() == before and 0 <= time.time()*1000-published < 604800000)
    expected = [{k: v for k, v in row.items() if k != 'detail'} for row in payload['entries']]
    check(version == payload['version'] and expected == [item['entry'] for item in json.loads(rows)])


def install(path, data, gid, mode, fd):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fchown(f.fileno(), 0, gid)
            os.fchmod(f.fileno(), mode)
            os.fsync(f.fileno())
            os.replace(temp, path)
            os.fsync(fd)
        finally:
            temp.unlink(missing_ok=True)


def execute(action, previous, encoded):
    data = base64.b64decode(encoded, validate=True)
    obj = json.loads(data)
    co = obj['company']
    check(co in ('orgbravo', 'orgalpha') and os.geteuid() == 0 and len(data) <= 131072)
    check(obj['schema'] == 1 and 0 < len(obj['entries']) <= 128)
    folder = Path(f'/var/lib/ai-ocean-discovery-{co}')
    file = folder/'expert-details.json'
    fd = os.open(folder, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        meta = os.fstat(fd)
        check(folder.resolve() == folder and meta.st_uid == 0 and stat.S_IMODE(meta.st_mode) == 0o750)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

        def read():
            if not os.path.lexists(file):
                return b''
            info = file.lstat()
            check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == 0 and
                  info.st_gid == meta.st_gid and stat.S_IMODE(info.st_mode) == 0o640 and 0 < info.st_size <= 131072)
            return file.read_bytes()

        old = read()
        base = digest(old) if old else 'empty'
        compare(co, obj)
        if action == 'install' and old != data:
            check(previous == base)
            if old:
                saved = folder/('.expert-history-' + base)
                if not saved.exists():
                    install(saved, old, 0, 0o600, fd)
                check(not saved.is_symlink() and saved.read_bytes() == old)
            compare(co, obj)
            install(file, data, meta.st_gid, 0o640, fd)
        result = read()
        check(action == 'plan' or result == data)
        compare(co, obj)
        print(json.dumps(dict(company=co, version=obj['version'], count=len(obj['entries']), previous=base,
                              current=digest(result) if result else 'empty', sha256=digest(data), changed=old != result)))
    finally:
        os.close(fd)
