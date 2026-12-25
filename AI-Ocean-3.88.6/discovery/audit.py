import hashlib
import json
import os
import pwd
import runpy
import stat
import subprocess
import time
from pathlib import Path

base = Path('/var/lib/ai-ocean-discovery')
code = Path('/opt/ai-ocean-discovery/current').resolve(strict=True)
service = 'ai-ocean-discovery.service'
timer = 'ai-ocean-discovery.timer'


def run(*args):
    return subprocess.check_output(args, timeout=12, text=True).strip()


def require(value):
    if not value:
        raise ValueError('invalid discovery status')


def timer_state():
    names = ('official.mjs', 'sync.py', service, timer)
    require(code.parent == Path('/opt/ai-ocean-discovery') and
            code.name == 'r-' + hashlib.sha256(b'\0'.join((code / k).read_bytes() for k in names)).hexdigest()[:24])
    require(run('systemctl', 'is-active', timer) == 'active')
    require(run('systemctl', 'is-enabled', timer) == 'enabled')
    require(run('systemctl', 'show', '-p', 'Result', '--value', service) == 'success')
    return runpy.run_path(str(code / 'sync.py'))


def history(at, engine):
    result = {}
    events = run('journalctl', '--no-pager', '-q', '-u', service, '--since=-48h', '-o', 'cat', '-n', '18000')
    last = 0
    for line in events.splitlines():
        if line.startswith('{"tick":') and '"requests24h"' in line:
            event = json.loads(line)
            last = max(last, event['tick'])
            for t, info in event['tenants'].items():
                counter = result.setdefault(t, {})
                counter[info['status']] = counter.get(info['status'], 0) + 1
    budget = engine['decode'](base / 'budget.json')
    engine['can_send'](budget, at)
    stamps = budget['calls']
    spacing = min((b-a for a,b in zip(stamps,stamps[1:])),default=None)
    require(len(stamps) <= engine['LIMIT'] and (spacing is None or spacing >= engine['INTERVAL']))
    require(0 <= at-last <= 240000)
    return dict(lastTick=last, attempts24h=len(stamps), minimumIntervalMs=spacing,
                cooldownUntil=budget.get('cooldown'), outcomes48h=result)


def check_tenant(t, engine, at):
    user = engine['CENTERS'][t]
    file = engine['catalog_path'](t)
    info = file.lstat()
    require(info.st_uid == 0 and info.st_gid == pwd.getpwnam(user).pw_gid
            and stat.S_IMODE(info.st_mode) == 0o640 and info.st_nlink == 1)
    for other, name in engine['CENTERS'].items():
        profile = pwd.getpwnam(name)
        rc = subprocess.run(['/usr/bin/test', '-r', file], user=profile.pw_uid,
                            group=profile.pw_gid, extra_groups=[], timeout=3).returncode
        require(rc == int(other != t))
    current = engine['decode'](file)
    require(current['tenant'] == t and current['generatedAt'] <= at < current['expiresAt'])
    rows = current['accounts']
    ids = {r['accountId'] for r in rows}
    require(len(ids) == len(rows) and len(rows) > 0)
    result = dict(total=len(ids), generatedAt=current['generatedAt'], expiresAt=current['expiresAt'],
                  latestSource=engine['snapshot'](t)==current['generatedAt'],
                  changed=sum(bool(r['previousName']) for r in rows),
                  scanned=sum(bool(r['verifiedAt']) for r in rows), failed=sum(r['failed'] for r in rows),
                  associations=sum(len(r['awemes']) for r in rows))
    active = engine['busy'](t)
    if active is not None:
        selected, last = active
        stamps = [max(last.get(r['accountId'], 0), r['verifiedAt'] or 0) for r in rows]
        result.update(selected=len(selected), covered24h=sum(at-x < engine['DAY'] for x in stamps),
                      pending=sum(r['accountId'] not in selected and
                                  (at-x >= engine['DAY'] or (r['changedAt'] or 0)>x) for r,x in zip(rows,stamps)))
    return result, ids


def main():
    require(os.geteuid() == 0)
    engine = timer_state()
    at = time.time_ns() // 1000000
    result = dict(at=at, release=code.name, **history(at,engine))
    company = {}
    seen = set()
    for t in engine['TENANTS']:
        company[t], ids = check_tenant(t, engine, at)
        require(seen.isdisjoint(ids))
        seen.update(ids)
    print(json.dumps(dict(**result, tenants=company, distinct=len(seen))))


if __name__ == '__main__':
    main()
