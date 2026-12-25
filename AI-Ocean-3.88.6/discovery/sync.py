#!/usr/bin/python3 -IB
import fcntl
import hashlib
import http.client
import json
import os
import pwd
import re
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

CENTERS = {'orgalpha': 'ai-orgalpha', 'orgbravo': 'oe-q-orgbravo'}

TENANTS = ('orgalpha', 'orgbravo')
BASE = Path('/var/lib/ai-ocean-discovery')
HERE = Path(__file__).resolve().parent
DAY = 86_400_000
INTERVAL = 60_000
LIMIT = 900
MAX_FILE = 32 * 1024 * 1024


def check(condition):
    if not condition:
        raise ValueError('invalid')


def now():
    return time.time_ns() // 1_000_000


def decode(path, maximum=MAX_FILE):
    info = path.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_size <= maximum and path.resolve() == path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        actual = os.fstat(stream.fileno())
        check(actual.st_ino == info.st_ino and actual.st_dev == info.st_dev and stat.S_ISREG(actual.st_mode))
        data = stream.read(maximum + 1)
        check(len(data) <= maximum)
        return json.loads(data)


def catalog_identity(info):
    return '/'.join(map(str, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)))


def atomic(path, data, gid=None, *, verification=None):
    content = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()
    check(len(content) <= MAX_FILE)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            stream.flush()
            if gid is not None:
                os.fchown(fd, -1, gid)
                os.fchmod(fd, 0o640)
            os.fsync(fd)
            if verification is not None:
                # 目录最后替换，旧中心继续读取原格式，重发同一份内容也不能混用核验记录。
                identity = catalog_identity(os.fstat(fd))
                metadata = dict(tenant=data['tenant'], identity=identity, digest=hashlib.sha256(content).hexdigest(),
                                accounts=verification)
                atomic(path.with_name('verification.json'), metadata, gid)
        os.replace(tmp, path)
        dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        Path(tmp).unlink(missing_ok=True)


def catalog_path(tenant):
    return BASE.with_name(BASE.name + '-' + tenant) / 'catalog.json'


def withdraw(tenant):
    path = catalog_path(tenant)
    path.unlink(missing_ok=True)
    path.with_name('verification.json').unlink(missing_ok=True)


def publish(tenant, state):
    path = catalog_path(tenant)
    data = state['catalog']
    info = path.parent.lstat()
    gid = pwd.getpwnam(CENTERS[tenant]).pw_gid
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == gid and
          stat.S_IMODE(info.st_mode) == 0o750 and data['tenant'] == tenant)
    atomic(path, data, gid, verification=state['verification'])
    state['published'] = catalog_identity(path.lstat())


def restore_verification(state, catalog, upper):
    if not state.get('catalog'):
        return
    if state.get('published') and catalog.exists() and state['published'] != catalog_identity(catalog.lstat()):
        state.pop('verification', None)
        state.pop('published')
    if 'verification' not in state:
        state['verification'] = {row['accountId']: dict(failedBefore=upper)
                                 for row in state['catalog']['accounts'] if row['failed']}


def official(tenant, *args):
    unit = 'oe-directory@' + tenant + '.service'
    root = subprocess.check_output(['/usr/bin/systemctl', 'show', '--property=WorkingDirectory',
                                   '--value', unit], text=True, timeout=4).strip()
    check(re.fullmatch('/opt/oceanengine-core/enterprise-releases/oe-query-[0-9a-f]{16,64}/core', root))
    folder = Path(root)
    check(folder.resolve() == folder and folder.stat().st_uid == 0 and not folder.stat().st_mode & 0o022)
    account = pwd.getpwnam('oe-report-' + tenant)
    cmd = ['/opt/oceanengine-core/runtime/bin/node', '--no-warnings', str(HERE / 'official.mjs'), tenant, *map(str, args)]
    result = subprocess.run(cmd, user=account.pw_uid, group=account.pw_gid, extra_groups=[],
                            cwd=root, env={'PATH': '/usr/bin:/bin'}, timeout=30, check=True,
                            capture_output=True, stdin=subprocess.DEVNULL)
    check(len(result.stdout) < MAX_FILE)
    reply = json.loads(result.stdout)
    check(isinstance(reply, dict) and type(reply.get('ok')) is bool)
    if reply['ok']:
        check(reply['tenant'] == tenant)
    return reply


def snapshot(tenant):
    os.seteuid(pwd.getpwnam('oe-report-' + tenant).pw_uid)
    try:
        record = decode(Path('/var/lib/oe-directory-' + tenant) / 'health.json', 8192)
    finally:
        os.seteuid(0)
    check(record['tenant'] == tenant and record['status'] == 'complete')
    at = now()
    check(0 < record['accountCount'] <= 4096 and record['generatedAtMs'] <= at < record['expiresAtMs']
          <= record['generatedAtMs'] + 2_700_000)
    return record['generatedAtMs']


def directory(tenant, state):
    generated = snapshot(tenant)
    previous = state.get('catalog')
    if previous and previous['generatedAt'] == generated:
        check(previous['tenant'] == tenant and not state.get('suspended'))
        return False
    result = official(tenant, 'directory')
    check(result['ok'] and result['generatedAt'] == generated and result['expiresAt'] > now()
          and all(re.fullmatch('[a-f0-9]{64}', result[k]) for k in ('authority', 'directoryVersion')))
    merge(state, result)
    return True


def merge(state, result):
    prior = state.get('catalog')
    current = result['generatedAt']
    check(prior is None or prior['tenant'] == result['tenant'] and prior['generatedAt'] < current)
    old = {a['accountId']: a for a in prior['accounts']} if prior else {}
    records = {}
    for row in result['accounts']:
        key, name = row['accountId'], row['name']
        check(re.fullmatch('[1-9][0-9]{0,31}', key) and key not in records and isinstance(name, str) and name.strip())
        rec = old.get(key)
        if rec is None:
            rec = dict(accountId=key, name=name, previousName=None, changedAt=current if prior else None,
                       verifiedAt=None, failed=False, awemes=[])
        elif name != rec['name']:
            rec = dict(rec, previousName=rec['name'], name=name, changedAt=current)
        records[key] = rec
    check(0 < len(records) <= 4096)
    partial = state.get('partial')
    if partial and (state.get('authority') != result['authority'] or partial['id'] not in records or
                    records[partial['id']]['name'] != old[partial['id']]['name'] or
                    current - partial['startedAt'] > 35 * 60_000):
        state.pop('partial')
        if partial['id'] in records:
            fail(state, records[partial['id']], 'changed', 1800, current)
    state['recent'] = {k: v for k, v in state.get('recent', {}).items()
                       if k in records and current - v < 3 * DAY}
    state.pop('suspended', None)
    state['directoryVersion'] = result.get('directoryVersion')
    state.update(authority=result['authority'], catalog=dict(tenant=result['tenant'], generatedAt=current,
                 expiresAt=result['expiresAt'], accounts=list(records.values())))
    state['retry'] = {k: v for k, v in state.get('retry', {}).items() if k in records}
    state['verification'] = {k: v for k, v in state.get('verification', {}).items() if k in records}


class SnapshotBusy(ValueError):
    pass


def busy(tenant, *, history=True):
    uid = pwd.getpwnam(CENTERS[tenant]).pw_uid
    path = Path('/var/lib/ai-ocean-' + tenant + '-v2') / (tenant + '-v2.sqlite')
    os.seteuid(uid)
    try:
        return monitor(path, lambda: ready_center(tenant, uid), history)
    finally:
        os.seteuid(0)


def ready_center(tenant, uid):
    folder = Path('/run/ai-ocean-' + tenant + '-v2')
    path = folder / 'operations.sock'
    check(stat.S_ISSOCK(path.lstat().st_mode) and path.stat().st_uid == uid)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        channel.settimeout(1.5)
        channel.connect(str(path))
        peer, owner, _ = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        check(peer > 1 and uid == owner)
        channel.sendall(b'GET /status HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n')
        with http.client.HTTPResponse(channel) as response:
            response.begin()
            check(response.status == 200)
            status = json.loads(response.read(65536))
    check(status['tenant'] == tenant and status['pid'] == peer and 0 <= now() - status['at'] < 5000)
    health = decode(folder / ('health-' + str(peer) + '.json'), 65536)
    if (not status['idle'] or not status['healthy'] or status['draining'] or status['paused']
            or not status['directoryReady'] or status['scopeErrors'] or not status['policyCurrent']
            or status['policyVersion'] != health['policyVersion'] or not health['ready'] or health['alerts']
            or not 0 <= now() - health['at'] < 120000 or health['backupFailed']
            or health['oceanExpiresAt'] < now() + 180000):
        return None
    return status['selected']


def stable(path):
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and path.resolve() == path)
    check(not any(os.path.lexists(str(path) + suffix) for suffix in ('-wal', '-shm')))
    journal = Path(str(path) + '-journal')
    marker = None
    try:
        j = journal.lstat()
    except FileNotFoundError:
        j = None
    if j:
        check(stat.S_ISREG(j.st_mode) and j.st_nlink == 1)
        if j.st_size:
            try:
                with os.fdopen(os.open(journal, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                    actual = os.fstat(f.fileno())
                    if (actual.st_dev, actual.st_ino) != (j.st_dev, j.st_ino) or f.read(8) != bytes(8):
                        raise SnapshotBusy('journal')
            except FileNotFoundError as err:
                raise SnapshotBusy('journal') from err
        marker = j.st_ino, j.st_ctime_ns, j.st_size
    return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size, marker


def read_monitor(path, expected, history):
    stamp = stable(path)
    with closing(sqlite3.connect(path.as_uri() + '?immutable=1&mode=ro', uri=True, timeout=0)) as db:
        db.executescript('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA temp_store=MEMORY;BEGIN')
        selected = set()
        for row, in db.execute('SELECT accountIds FROM td_selection WHERE enabled=1'):
            ids = json.loads(row)
            check(isinstance(ids, list) and 0 < len(ids) <= 1024 and
                  all(isinstance(k, str) and re.fullmatch('[1-9][0-9]{0,31}', k) for k in ids) and
                  len(ids) == len(set(ids)))
            selected.update(ids)
        last = {}
        if history:
            at = now()
            last = {k: t for k, t in db.execute("SELECT accountId,json_extract(data,'$.awemes.at') FROM td_center_account")
                    if type(t) is int and 0 < t <= at}
    if stable(path) != stamp:
        raise SnapshotBusy('commit')
    check(type(expected) is int and len(selected) == expected)
    return selected, last


def monitor(path, expected, history):
    # 只对本机提交中的短暂冲突重读。授权不符、状态不明或超时不接受旧证据。
    delays = (0, .04, .12, .24)
    for attempt, delay in enumerate(delays):
        if delay:
            time.sleep(delay)
        count = expected()
        if count is None:
            return None
        try:
            return read_monitor(path, count, history)
        except SnapshotBusy:
            if attempt == len(delays) - 1:
                raise


def due(state, selected, last, at):
    partial = state.get('partial')
    candidates = []
    for row in state['catalog']['accounts']:
        key = row['accountId']
        verified = max(row['verifiedAt'] or 0, last.get(key, 0))
        if key in selected or state['retry'].get(key, {}).get('until', 0) > at:
            continue
        if partial and partial['id'] == key:
            if at - partial['startedAt'] <= 35 * 60_000 and last.get(key, 0) < partial['startedAt']:
                return row, partial['next']
            state.pop('partial', None)
        changed = (row['changedAt'] or 0) > verified
        if changed or verified + DAY <= at:
            recent = state.get('recent', {}).get(key)
            priority = 0 if changed else 1 if recent and at - recent < 3 * DAY else 2
            candidates.append(((priority, verified, key), row))
    if not candidates:
        return None
    return min(candidates, key=lambda x: x[0])[1], 1


class PageConflict(ValueError):
    pass


def record_verification(state, row, at, outcome):
    records = state.setdefault('verification', {})
    key = row['accountId']
    previous = records.get(key, {})
    success = previous.get('succeededAt', row['verifiedAt'])
    failure = previous.get('failedAt')
    if outcome == 'success':
        success = max(success or 0, at)
    elif outcome == 'failure':
        failure = max(failure or 0, at)
    elif row['failed'] and failure is None:
        # 旧目录缺少失败时间，未读完所有页前保留原警示。
        return
    records[key] = dict(source='discovery', attemptedAt=max(at, previous.get('attemptedAt', 0), success or 0),
                        succeededAt=success, failedAt=failure)
    row['failed'] = failure is not None and failure >= (success or 0)
    return records[key]


def absorb(state, row, reply, page, at):
    key = row['accountId']
    batch = state.get('partial') if page > 1 else None
    check(reply['tenant'] == state['catalog']['tenant'] and reply['generatedAt'] == state['catalog']['generatedAt']
          and reply['accountId'] == key and reply['page'] == page and 1 <= page <= reply['pages'] <= 12)
    total = reply['total']
    check(type(total) is int and 0 <= total <= 1200 and reply['pages'] == max(1, (total + 99) // 100)
          and len(reply['rows']) == min(100, total - 100 * (page - 1)))
    if batch is None:
        check(page == 1)
        batch = {'id': key, 'startedAt': at, 'total': reply['total'], 'pages': reply['pages'], 'next': 1, 'rows': {}}
    check(batch['id'] == key and batch['next'] == page)
    if batch['total'] != total or batch['pages'] != reply['pages']:
        raise PageConflict('count-change')
    incoming = {item['awemeId']: item['name'] for item in reply['rows']}
    if len(incoming) != len(reply['rows']) or not incoming.keys().isdisjoint(batch['rows']):
        raise PageConflict('duplicate')
    batch['rows'].update(incoming)
    if page < batch['pages']:
        batch['next'] += 1
        state['partial'] = batch
        record_verification(state, row, at, 'partial')
        return False
    check(len(batch['rows']) == total)
    state.pop('partial', None)
    record = record_verification(state, row, at, 'success')
    if row['failed'] or record['succeededAt'] > at:
        if row['failed'] and row['verifiedAt'] != record['succeededAt']:
            row.update(verifiedAt=None, awemes=[])
        return False
    links = [dict(awemeId=h, name=n) for h, n in sorted(batch['rows'].items())]
    if row['verifiedAt'] and links != row['awemes']:
        state.setdefault('recent', {})[key] = at
    row.update(verifiedAt=at, awemes=links)
    state['retry'].pop(key, None)
    return True


def fail(state, row, reason, retry, at):
    key = row['accountId']
    state.pop('partial', None)
    record = record_verification(state, row, at, 'failure')
    if not row['failed'] or record['failedAt'] > at:
        return
    errors = min(8, 1 + state['retry'].get(key, {}).get('errors', 0))
    delay = max(retry, min(21600, 300 * 2 ** (errors - 1)))
    state['retry'][key] = dict(errors=errors, until=at + 1000 * delay, reason=reason)


def system_ready():
    mem = Path('/proc/meminfo').read_text()
    available = int(re.search(r'^MemAvailable:\s+(\d+)', mem, re.M)[1])
    return (available >= 512 * 1024 and os.getloadavg()[0] < (os.cpu_count() or 1) * .8
            and os.statvfs(BASE).f_bavail * os.statvfs(BASE).f_frsize > 1024 ** 3)


def can_send(ledger, at):
    stamps = ledger['calls']
    check(isinstance(stamps, list) and all(type(s) is int and 0 < s <= at for s in stamps)
          and stamps == sorted(stamps))
    ledger['calls'] = [s for s in stamps if at - s < DAY]
    return (len(ledger['calls']) < LIMIT and (not stamps or at - stamps[-1] >= INTERVAL)
            and ledger.get('cooldown', 0) <= at)


def check_reply(tenant, state, row, page, reply, active, at):
    catalog = state['catalog']
    if not reply['ok']:
        check(active is not None and row['accountId'] not in active[0]
              and reply['category'] in ('http', 'business', 'transport'))
    check(not state.get('suspended') and tenant == catalog['tenant'] == reply['tenant']
          and reply['accountId'] == row['accountId'] and reply['page'] == page
          and reply['generatedAt'] == catalog['generatedAt'] <= at < catalog['expiresAt'] == reply['expiresAt']
          and all(re.fullmatch('[a-f0-9]{64}', state[k]) and reply[k] == state[k]
                  for k in ('authority', 'directoryVersion')))


def reject_read(state, row, ledger, reason, retry, at):
    fail(state, row, reason, retry, at)
    if row['failed']:
        row.update(verifiedAt=None, awemes=[])
    if reason not in ('temporary', 'limited', 'timeout', 'page-conflict'):
        state['suspended'] = True
    ledger['cooldown'] = max(ledger.get('cooldown', 0), at + max(300, retry) * 1000)


def execute(tenant, state, job, ledger, stats):
    row, page = job
    at = now()
    check(can_send(ledger, at))
    ledger['calls'].append(at)
    ledger['last'] = tenant
    atomic(BASE / 'budget.json', ledger)
    generated = state['catalog']['generatedAt']
    reason, retry = 'unavailable', 0
    stats['stage'] = 'local'
    try:
        position = state['catalog']['accounts'].index(row) // 100 + 1
        reply = official(tenant, 'read', row['accountId'], page, generated, position,
                         state['authority'], state['directoryVersion'], state['catalog']['expiresAt'])
        category = reply.get('category')
        if not reply['ok']:
            check(type(reply['retrySeconds']) is int and reply['retrySeconds'] >= 0)
            retry = reply['retrySeconds']
        if category in ('http', 'business', 'transport', 'response', 'recheck'):
            stats['stage'] = category
            code = reply.get('code')
            if type(code) is int and 0 < code <= 99_999_999:
                stats['code'] = code
        if reply['ok'] or reply.get('reason') in ('temporary', 'limited', 'timeout'):
            stats['stage'] = 'recheck'
            active = None if reply['ok'] else busy(tenant, history=False)
            check(snapshot(tenant) == generated)
            check_reply(tenant, state, row, page, reply, active, now())
            if reply['ok']:
                stats['stage'] = 'page'
                try:
                    complete = absorb(state, row, reply, page, now())
                except PageConflict as conflict:
                    stats['stage'] = str(conflict)
                    stats['recheck'] = 'selection'
                    active = busy(tenant, history=False)
                    check(active is not None and row['accountId'] not in active[0])
                    stats['recheck'] = 'directory'
                    check(snapshot(tenant) == generated)
                    stats['recheck'] = 'reply'
                    check_reply(tenant, state, row, page, reply, active, now())
                    del stats['recheck']
                    reject_read(state, row, ledger, 'page-conflict', 0, now())
                    atomic(BASE / 'budget.json', ledger)
                    return 'page-conflict'
                del stats['stage']
                return 'verified' if complete else 'partial'
            stats['stage'] = category
        check(reply['reason'] in ('unavailable', 'limited', 'changed', 'revoked', 'malformed', 'timeout', 'temporary'))
        reason = reply['reason']
    except SnapshotBusy:
        stats['recheck'] = 'snapshot-busy'
        reason = 'unavailable'
    except Exception:
        reason = 'unavailable'
    reject_read(state, row, ledger, reason, retry, now())
    atomic(BASE / 'budget.json', ledger)
    return reason


def tick(mode):
    ledger = decode(BASE / 'budget.json', 102400)
    first = 1 if ledger.get('last') == TENANTS[0] else 0
    permitted = can_send(ledger, now())
    pending = mode == 'refresh' and permitted and system_ready()
    results = {}
    for tenant in TENANTS[first:] + TENANTS[:first]:
        path = BASE / (tenant + '.json')
        try:
            state = decode(path) if path.exists() else {}
            catalog = catalog_path(tenant)
            if state:
                restore_verification(state, catalog, min(now(), path.lstat().st_mtime_ns // 1_000_000))
            changed = directory(tenant, state)
            stats = {}
            result = 'directory' if changed else 'steady'
            if pending and state.get('directoryVersion'):
                result = 'deferred'
                job = None
                try:
                    active = busy(tenant)
                    if active is not None:
                        at = now()
                        selected, last = active
                        stamps = [(r['changedAt'] or 0, max(r['verifiedAt'] or 0, last.get(r['accountId'], 0)))
                                  for r in state['catalog']['accounts'] if r['accountId'] not in selected]
                        stats = dict(selected=len(selected), candidates=len(stamps),
                                     due=sum(change > verified or at - verified >= DAY for change, verified in stamps))
                        job = due(state, selected, last, at)
                        if not job:
                            result = 'current'
                except Exception as err:
                    result = 'yield-' + type(err).__name__
                if job:
                    pending = False
                    changed = True
                    result = execute(tenant, state, job, ledger, stats)
            data = state['catalog']
            if state.get('suspended'):
                withdraw(tenant)
                state.pop('published', None)
                atomic(path, state)
            elif changed or not state.get('published') or not catalog.exists() or not catalog.with_name('verification.json').exists():
                publish(tenant, state)
                atomic(path, state)
            results[tenant] = dict(status=result, total=len(data['accounts']),
                                   refreshed=sum(a['verifiedAt'] is not None for a in data['accounts']),
                                   failures=len(state['retry']), **stats)
        except Exception as err:
            withdraw(tenant)
            results[tenant] = dict(status='unavailable-' + type(err).__name__)
    print(json.dumps({'tick': now(), 'requests24h': len(ledger['calls']), 'tenants': results}, separators=(',', ':')))
    return int(any(x['status'].startswith('unavailable-') for x in results.values()))


def main(mode):
    check(mode in ('refresh', 'directory') and os.geteuid() == 0)
    os.umask(0o077)
    info = BASE.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700)
    with (BASE / 'sync.lock').open('a') as guard:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return tick(mode)


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))

