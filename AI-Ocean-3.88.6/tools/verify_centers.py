"""python3 -IB - [orgbravo|orgalpha] < tools/verify_centers.py
退出码 0 通过，1 发现异常，2 无法完成核验，3 暂态或有进行中的操作，需稍后复核。
"""
import hashlib
import json
import os
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys
import time
from http.client import HTTPResponse
from pathlib import Path

USERS = {'orgbravo': 'oe-q-orgbravo', 'orgalpha': 'ai-orgalpha'}
MINUTE = 60_000
DIGEST = re.compile('[0-9a-f]{64}')
COUNTS = ('singleLeases', 'roomLeases', 'unresolved', 'twoStep', 'armed', 'policies', 'flights', 'changing')
API = {'api_failures', 'rate_limited', 'ocean_expiring', 'ocean_expired'}
ALERTS = API | {'backup_failed', 'collection_stalled', 'order_abnormal', 'disk_low', 'memory_high', 'resources_failed'}


def require(condition):
    if not condition:
        raise ValueError()


def now():
    return time.time_ns() // 1_000_000


def number(value):
    return type(value) is int and 0 <= value <= 2**53 - 1


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def parse(data):
    result = json.loads(data.decode('utf-8'), object_pairs_hook=unique)
    require(type(result) is dict)
    return result


def folder(path, uid, modes):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == uid and
            stat.S_IMODE(info.st_mode) in modes and path.resolve(strict=True) == path)


def read(path, uid, modes, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == uid and
                stat.S_IMODE(info.st_mode) in modes and 0 < info.st_size <= limit)
        data = file.read(info.st_size + 1)
        require(len(data) == info.st_size and os.fstat(fd).st_ctime_ns == info.st_ctime_ns)
        return data


def release(base, tenant, owner):
    current = base / 'current'
    require(current.lstat().st_uid == owner)
    target = base / os.readlink(current)
    require(target.parent == base / 'releases' and DIGEST.fullmatch(target.name))
    files = {}
    todo = [target]
    remaining = 16 * 1024**2
    build = None
    while todo:
        directory = todo.pop()
        folder(directory, owner, (0o755,))
        for path in directory.iterdir():
            remaining -= 4096
            require(remaining > 0)
            mode = path.lstat().st_mode
            if stat.S_ISDIR(mode):
                todo.append(path)
                continue
            require(stat.S_ISREG(mode) and path.suffix in ('.mjs', '.js', '.py', '.example', '.service', '.timer'))
            data = read(path, owner, (0o644,), min(remaining, 2 * 1024**2))
            remaining -= len(data)
            name = path.relative_to(target).as_posix()
            files[name] = hashlib.sha256(data).hexdigest()
            if name == f'src/{tenant}/center-version.mjs':
                build = re.search(rb"^export const releaseBuild = '([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})';$", data, re.M)
    require(build and f'src/{tenant}/server.mjs' in files and current.resolve(strict=True) == target)
    tree = ''.join(name + '\0' + files[name] + '\n' for name in sorted(files))
    digest = hashlib.sha256(tree.encode()).hexdigest()
    return target, dict(build=build[1].decode(), files=len(files), sha256=digest, matches=digest == target.name)


def system_units(tenants):
    names = [unit for t in tenants for unit in (f'ai-ocean-{t}-v2.service', f'oe-control-{t}.service')]
    if 'orgbravo' in tenants:
        names += ['ai-ocean-orgbravo-v2-backup.timer', 'ai-ocean-orgbravo-v2-backup.service']
    fields = ('Id,LoadState,ActiveState,MainPID,User,WorkingDirectory,Result,NRestarts,'
              'ActiveEnterTimestampMonotonic,ExecMainExitTimestampMonotonic')
    process = subprocess.run(['/usr/bin/systemctl', 'show', '--all', '--no-pager', '--property=' + fields, *names],
                             timeout=4, env={'LC_ALL': 'C'}, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    require(0 < len(process.stdout) <= 32768)
    units = {}
    for block in re.split(r'\n\n+', process.stdout.decode().strip()):
        unit = dict(line.split('=', 1) for line in block.splitlines())
        require(unit['Id'] in names and unit['Id'] not in units)
        units[unit['Id']] = unit
    require(process.returncode == 0 or len(units) < len(names) or any(u.get('LoadState') != 'loaded' for u in units.values()))
    return units


def active(unit):
    return unit.get('LoadState') == 'loaded' and unit.get('ActiveState') == 'active'


def elapsed(unit):
    started = int(unit.get('ActiveEnterTimestampMonotonic', 0))
    return (time.monotonic_ns() // 1000 - started) // 1000 if started else -1


def policy(path, tenant, owner):
    folder(path, owner, (0o700, 0o711, 0o750, 0o755))
    data = parse(read(path / 'project-policy.json', owner, (0o400, 0o440), 512 * 1024))
    require(data['tenant'] == tenant and DIGEST.fullmatch(data['policyVersion']) and
            type(data['collectionPaused']) is bool)
    accounts, controls = data['collectionAccountIds'], data['controlAccountIds']
    require(type(accounts) is list and type(controls) is list and
            0 < len(accounts) == len(set(accounts)) <= 4096 and
            all(re.fullmatch('[1-9][0-9]{0,31}', value) for value in accounts) and
            len(controls) == len(set(controls)) and set(controls) <= set(accounts))
    return data['policyVersion'], dict(configured=len(accounts), controls=len(controls), paused=data['collectionPaused'])


def identities(data):
    require(DIGEST.fullmatch(data['policyVersion']) and number(data['at']) and data['at'] > 0)
    require(all(type(data[k]) is bool for k in ('paused', 'policyCurrent', 'adminRequired')))
    require(all(number(data[k]) and data[k] <= 4096 for k in ('configured', 'devices', 'administrators', 'scopeErrors')))


def health(path, uid, pid):
    folder(path, uid, (0o700,))
    data = parse(read(path / f'health-{pid}.json', uid, (0o600,), 2048))
    identities(data)
    require(number(data['candidates']) and data['configured'] <= data['candidates'] <= 4096)
    require(all(type(data[k]) is bool for k in ('ready', 'orders', 'backupFailed')))
    require(all(number(data[k]) and data[k] <= 4096 for k in ('accounts', 'selected')))
    require(all(data[k] is None or number(data[k]) for k in ('directoryAt', 'backupAt', 'oceanExpiresAt', 'diskFreeBytes')))
    require(type(data['alerts']) is list and all(type(code) is str for code in data['alerts']))
    return data


def operations(path, uid, pid, tenant):
    folder(path, uid, (0o700,))
    sock = path / 'operations.sock'
    info = sock.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
        channel.settimeout(3)
        channel.connect(str(sock))
        if sys.platform == 'linux':
            peer = channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            require(struct.unpack('iII', peer)[:2] == (pid, uid))
        channel.sendall(b'GET /status HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n')
        with HTTPResponse(channel) as response:
            response.begin()
            require(response.status == 200 and response.headers.get_content_type() == 'application/json')
            body = response.read(8193)
            require(len(body) <= 8192 and response.length in (0, None))
    data = parse(body)
    identities(data)
    require(data['tenant'] == tenant and number(data['pid']) and data['pid'] == pid and 0 <= now() - data['at'] <= 4000)
    require(all(type(data[k]) is bool for k in ('healthy', 'directoryReady', 'draining', 'idle')))
    require(all(number(data[k]) and data[k] <= 2**31 - 1 for k in (*COUNTS, 'writable')))
    if 'controlAccounts' in data or 'controlPairs' in data:
        require(number(data['controlAccounts']) and number(data['controlPairs']) and
                data['controlAccounts'] <= data['configured'] and
                data['controlAccounts'] <= data['controlPairs'] <= 2**31 - 1 and
                bool(data['controlAccounts']) == bool(data['controlPairs']))
    require(data['idle'] == (not any(data[k] for k in COUNTS)) and data['twoStep'] <= data['unresolved'])
    return data


def encrypted(path, owner, backup_at, at):
    folder(path, owner, (0o755,))
    record = parse(read(path / 'last-success.json', owner, (0o644,), 2048))
    snapshot, published, checked = (record[k] for k in ('snapshotAt', 'publishedAt', 'checkedAt'))
    require(all(map(number, (snapshot, published, checked))) and 0 < snapshot <= published <= checked <= at)
    status = 'covered' if backup_at == snapshot else 'pending'
    if not backup_at:
        status = 'unknown'
    elif backup_at > at or (backup_at > snapshot and at - backup_at >= 95 * MINUTE) or (
            backup_at < snapshot and at - snapshot >= 5 * MINUTE):
        status = 'stale'
    if at - checked >= 95 * MINUTE or at - snapshot >= 465 * MINUTE:
        status = 'stale'
    return dict(status=status, snapshotAgeSec=(at - snapshot) // 1000, publishedAgeSec=(at - published) // 1000,
                checkedAgeSec=(at - checked) // 1000)


def check_encrypted(result, units, name, report):
    timer, job = units.get(name + '-backup.timer', {}), units.get(name + '-backup.service', {})
    running = job.get('ActiveState') == 'activating'
    success = job.get('LoadState') == 'loaded' and job.get('Result') == 'success'
    if not active(timer):
        result['problems'].append('backup_timer')
    if not success:
        result['problems'].append('backup_service')
    try:
        state = encrypted(Path('/var/lib') / (name + '-backup-status'), 0, report and report['backupAt'], now())
    except FileNotFoundError:
        starting = (active(timer) and success and job.get('ExecMainExitTimestampMonotonic') == '0' and
                    0 <= elapsed(timer) < (37 if running else 7) * MINUTE)
        state = dict(status='initializing' if starting else 'missing')
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        state = dict(status='invalid')
    result['encryptedBackup'] = dict(state, timerActive=active(timer), serviceSuccess=success, running=running)
    status = state['status']
    if status != 'covered':
        group = 'pending' if status in ('initializing', 'pending', 'unknown') else 'problems'
        result[group].append('encrypted_backup_' + status)


def assess(result, tenant, report, state, published, starting, at):
    problems, pending = result['problems'], result['pending']
    if published:
        version, scope = published
        result['policy'] = scope
        if scope['paused']:
            problems.append('paused')
        for source, total in ((report, 'candidates'), (state, 'configured')):
            if source and (source['policyVersion'] != version or source[total] != scope['configured'] or
                           source['paused'] != scope['paused']):
                problems.append('policy_mismatch')
    for source in (report, state):
        if not source:
            continue
        if not source['policyCurrent']:
            problems.append('policy_changed')
        if source['scopeErrors']:
            problems.append('identity_scope')
        if not source['devices'] or source['adminRequired'] and not source['administrators']:
            problems.append('device_access')
    if report:
        def age(stamp):
            return (at - stamp) // 1000 if stamp else None

        alerts = {code if code in ALERTS else 'unknown_alert' for code in report['alerts']}
        problems.extend(sorted(alerts))
        result['health'] = dict(ageSec=age(report['at']), directoryAgeSec=age(report['directoryAt']),
                                ready=report['ready'], candidates=report['candidates'], configured=report['configured'],
                                accounts=report['accounts'], selected=report['selected'],
                                orders=report['orders'], apiAlerts=sorted(alerts & API), otherAlerts=sorted(alerts - API))
        failed = report['backupFailed'] or 'backup_failed' in alerts
        fresh = bool(report['backupAt'] and 0 <= at - report['backupAt'] < 370 * MINUTE)
        result['backup'] = dict(ageSec=age(report['backupAt']), failed=failed, fresh=fresh)
        if failed:
            problems.append('backup_failed')
        if not report['backupAt']:
            problems.append('backup_missing')
        elif not fresh:
            problems.append('backup_stale')
        if not 0 <= at - report['at'] < 5 * MINUTE:
            problems.append('health_stale')
        if (report['diskFreeBytes'] or 0) < 512 * 1024**2:
            problems.append('disk_low')
        if not report['paused']:
            recent = report['directoryAt'] and 0 <= at - report['directoryAt'] < 5 * MINUTE
            if not recent or not report['ready'] or report['accounts'] != report['configured']:
                waiting = starting or recent and state and state['directoryReady'] and not report['ready']
                (pending if waiting else problems).append('directory_report')
            if report['orders'] != (tenant == 'orgbravo'):
                problems.append('orders_configuration')
            expiry = report['oceanExpiresAt']
            if not expiry:
                (pending if starting else problems).append('authorization_unknown')
            elif expiry <= at + 60 * MINUTE:
                problems.append('ocean_expired' if expiry <= at else 'ocean_expiring')
    if state:
        result['control'] = {k: state[k] for k in ('healthy', 'policyCurrent', 'paused', 'configured', 'devices',
                             'administrators', 'scopeErrors', 'directoryReady', 'writable', 'draining')}
        result['operations'] = {k: state[k] for k in ('idle', *COUNTS)}
        if not state['healthy']:
            problems.append('center_unhealthy')
        if not state['idle']:
            pending.append('operations_busy')
        if state['draining']:
            pending.append('draining')
        if not state['paused'] and not state['directoryReady']:
            (pending if starting or report and report['ready'] else problems).append('directory_live')
        if published:
            controls = state.get('controlAccounts', scope['controls'])
            if 'controlAccounts' in state:
                result['control'].update(controlAccounts=controls, controlPairs=state['controlPairs'])
                if controls > scope['controls']:
                    problems.append('control_scope')
            expected = 0 if state['paused'] or state['draining'] or not state['directoryReady'] else controls
            if state['writable'] != expected:
                (problems if state['writable'] > expected else pending).append('writable_mismatch')


def inspect(tenant, units):
    result = dict(problems=[], errors=[], pending=[])
    name = f'ai-ocean-{tenant}-v2'
    base, runtime = Path('/opt') / name, Path('/run') / name
    service, gateway = units.get(name + '.service', {}), units.get(f'oe-control-{tenant}.service', {})
    pid, restarts = int(service.get('MainPID', 0)), int(service.get('NRestarts', 0))
    require(0 <= pid < 2**31 and 0 <= restarts < 2**32)
    live = active(service) and pid > 0 and service.get('Result') == 'success'
    starting = live and 0 <= elapsed(service) < 5 * MINUTE
    gateway_ok = active(gateway) and int(gateway.get('MainPID', 0)) > 0 and gateway.get('Result') == 'success'
    result['service'] = dict(active=live, pid=pid, restarts=restarts, gateway=gateway_ok)
    if not live or restarts:
        result['problems'].append('center_service')
    if not gateway_ok:
        result['problems'].append('control_service')
    if service.get('User') != USERS[tenant] or service.get('WorkingDirectory') != str(base / 'current'):
        result['problems'].append('service_settings')

    def collect(label, fn, *args):
        try:
            return fn(*args)
        except FileNotFoundError:
            group = 'pending' if starting and label in ('health', 'operations') else 'errors'
            result[group].append(label + '_missing')
        except Exception:
            result['errors'].append(label + '_invalid')

    tree = collect('release', release, base, tenant, 0)
    if tree:
        target, result['release'] = tree
        if not result['release']['matches']:
            result['problems'].append('release_digest')
    published = collect('policy', policy, Path('/etc') / name, tenant, 0)
    report = state = None
    if live and service.get('User') == USERS[tenant]:
        uid = pwd.getpwnam(USERS[tenant]).pw_uid
        report = collect('health', health, runtime, uid, pid)
        state = collect('operations', operations, runtime, uid, pid, tenant)
        if tree and (collect('cwd', os.readlink, f'/proc/{pid}/cwd') != str(target) or
                     (base / 'current').resolve() != target):
            result['problems'].append('running_release')
    assess(result, tenant, report, state, published, starting, now())
    if tenant == 'orgbravo':
        check_encrypted(result, units, name, report)
    result['problems'] = sorted(set(result['problems']))
    return result


def main(args):
    if args and (len(args) != 1 or args[0] not in USERS):
        print(json.dumps(dict(ok=False, exitCode=2, error='arguments', usage=__doc__)))
        return 2
    tenants = args or USERS
    try:
        units = system_units(tenants)
    except Exception:
        print(json.dumps(dict(ok=False, exitCode=2, error='systemctl')))
        return 2
    centers = {}
    for tenant in tenants:
        try:
            centers[tenant] = inspect(tenant, units)
        except Exception:
            centers[tenant] = dict(problems=[], errors=['inspection'], pending=[])
    code = next((code for key, code in [('errors', 2), ('problems', 1), ('pending', 3)]
                 if any(center[key] for center in centers.values())), 0)
    print(json.dumps(dict(ok=code == 0, exitCode=code, centers=centers), separators=(',', ':')))
    return code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
