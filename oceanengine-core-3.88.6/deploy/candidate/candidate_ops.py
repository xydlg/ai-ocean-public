"""管理单独安装的只读实例。只允许升级候选程序与报表后端依赖。"""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

sys.path.insert(0,str(Path(__file__).resolve().parent))
import install_candidate as setup

CURRENT=setup.ROOT/'company-current'
RELEASES=setup.ROOT/'company-releases'
CONTROL='oe-control-orgbravo.service'
ROUTER='oe-company-router.service'
BACKENDS=['oe-company@'+name+'.service' for name in setup.TENANTS]
APPS=[ROUTER,CONTROL,*BACKENDS]
SCOPES=['oe-query-scope.timer',*['oe-core-grant-'+name+'.socket' for name in setup.TENANTS]]
TEMPLATE='oe-company@.service'
INDEX=setup.CFG/'units.json'

def running():
    return setup.ctl('show','-p','ActiveState','--value',*APPS,*SCOPES).split()==['active']*7

def verify_release():
    root=CURRENT.resolve(strict=True)
    manifest=(root/'SHA256SUMS').read_text().splitlines()
    files={}
    for line in manifest:
        digest,name=line.split('  ',1)
        path=root/name
        setup.check(path.is_relative_to(root) and path.resolve(strict=True)==path and name not in files,'invalid_path')
        files[name]=path.read_bytes()
        setup.check(setup.sha(files[name])==digest,'changed_file')
    setup.check({p for p in root.rglob('*') if not p.is_dir()}=={root/k for k in [*files,'SHA256SUMS']},'extra_file')
    setup.check(all((setup.SYSTEM/k).read_bytes()==v for k,v in setup.render(files).items()),'unit_mismatch')
    setup.check(json.loads((setup.CFG/'orgbravo'/'policy.json').read_bytes())==json.loads(setup.read_policy()),'roster_changed')
    return len(files)

def start():
    verify_release()
    setup.ctl('start','oe-query-scope.service')
    setup.ctl('start',*SCOPES)
    setup.ctl('start',*BACKENDS)
    setup.ctl('start',ROUTER,CONTROL)
    time.sleep(2)
    setup.check(running(),'not_started')

def stop():
    setup.ctl('stop',*APPS)
    setup.ctl('stop',*SCOPES)
    setup.ctl('stop','oe-query-scope.service')

def replace(path,raw,mode):
    with tempfile.TemporaryDirectory(dir=path.parent) as folder:
        staged=Path(folder)/path.name
        setup.new(staged,raw,mode)
        os.replace(staged,path)

def point_to(path):
    with tempfile.TemporaryDirectory(dir=setup.ROOT) as folder:
        link=Path(folder)/CURRENT.name
        link.symlink_to(path)
        os.replace(link,CURRENT)

def check_units():
    recorded=json.loads(INDEX.read_bytes())
    setup.check(recorded.keys()==setup.UNITS|{setup.SLICE},'unknown_units')
    for name,digest in recorded.items():
        path=setup.SYSTEM/name
        setup.check(path.is_file() and not path.is_symlink() and setup.sha(path.read_bytes())==digest,'changed_unit')
    setup.check(CURRENT.is_symlink() and CURRENT.resolve(strict=True).parent==RELEASES,'unknown_release')
    setup.check(not any(setup.ctl('show','-p','DropInPaths','--value',unit) for unit in [*SCOPES,*APPS]),'unit_overrides')
    return recorded

def upgrade(archive,digest,expected):
    prior=CURRENT.resolve(strict=True)
    setup.check(prior.name==expected and running(),'unexpected_current')
    old=check_units()
    files=setup.read_package(archive,digest)
    units=setup.render(files)
    changed={k for k,v in units.items() if setup.sha(v)!=old[k]}
    setup.check(changed<= {TEMPLATE},'unsupported_unit_change')
    with tempfile.TemporaryDirectory(dir='/run') as temp:
        for k,v in units.items(): setup.new(Path(temp)/k,v,0o644)
        subprocess.run(['systemd-analyze','verify','--man=no','--generators=no','--recursive-errors=no',
                        *[str(Path(temp)/k) for k in units]],check=True)
    target=RELEASES/digest[:24]
    setup.check(not os.path.lexists(target),'release_exists')
    setup.folder(target,0o755)
    for name,data in sorted(files.items()):
        d=target
        for part in Path(name).parts[:-1]:
            d=d/part
            if not d.exists(): setup.folder(d,0o755)
        setup.new(target/name,data,0o644)
        setup.check((target/name).read_bytes()==data,'bad_file')
    original=(setup.SYSTEM/TEMPLATE).read_bytes()
    saved=INDEX.read_bytes()
    try:
        if changed:
            replace(setup.SYSTEM/TEMPLATE,units[TEMPLATE],0o644)
            index=json.dumps({k:setup.sha(v) for k,v in units.items()}).encode()
            replace(INDEX,index,0o600)
            setup.ctl('daemon-reload')
        point_to(target)
        setup.ctl('restart',*APPS)
        time.sleep(3)
        setup.check(running(),'restart_failed')
        check_units()
        verify_release()
    except BaseException:
        point_to(prior)
        if changed:
            replace(setup.SYSTEM/TEMPLATE,original,0o644)
            replace(INDEX,saved,0o600)
            setup.ctl('daemon-reload')
        setup.ctl('restart',*APPS)
        raise

def main(args):
    setup.check(os.geteuid()==0,'root_required')
    os.umask(0o077)
    with (setup.CFG/'ops.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        before=setup.origin() if args!=['stop'] else None
        check_units()
        if len(args)==4 and args[0]=='upgrade':
            upgrade(Path(args[1]),args[2],args[3])
        elif args==['start']: start()
        elif args==['stop']: stop()
        elif args!=['status']: raise SystemExit('usage: status | start | stop | upgrade TAR SHA256 CURRENT_ID')
        if before is not None: setup.check(before==setup.origin(),'production_changed')
        count=verify_release() if args!=['stop'] else None
        print(json.dumps(dict(active=running(),release=CURRENT.resolve().name,unchanged=True if before is not None else None,files=count)))

if __name__=='__main__': main(sys.argv[1:])
