"""为 deploy.example.invalid 安装独立的只读候选单元。不会启用自启动、变更原服务或接手续期。"""
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import subprocess
import sys
import tarfile
from io import BytesIO
import tempfile

ROOT = Path('/opt/oceanengine-core')
CFG = Path('/etc/oe-shadow')
SCOPE = Path('/var/lib/oceanengine-query/scope')
SYSTEM = Path('/etc/systemd/system')
NAMES = ['oe-control', 'oe-router', 'oe-report-orgalpha', 'oe-report-orgbravo']
PROD = ['ai-ocean-orgbravo-v2.service', 'oe-delivery-orgbravo.socket', 'ads-daily-refresh.timer',
        'ads-daily-orgalpha-refresh.timer']
TENANTS = ('orgalpha','orgbravo')
APP = dict(orgalpha='9000000000000101', orgbravo='9000000000000102')
AI = Path('/etc/ai-ocean-orgbravo-v2/config.json')
UNITS = {'oe-company-router.service','oe-company@.service','oe-control-orgbravo.service',
         'oe-query-scope.timer','oe-query-scope.service'} | {
         'oe-core-grant-'+t+s for t in TENANTS for s in ('.socket','@.service')}
SLICE = 'oecandidate.slice'

def check(ok, code):
    if not ok:
        raise SystemExit(code)

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def ctl(*args):
    return subprocess.check_output(['systemctl',*args], text=True).strip()

def origin():
    out = ctl('show','-p','Id,ActiveState,MainPID,ActiveEnterTimestampMonotonic,NeedDaemonReload',*PROD)
    check(out.count('ActiveState=active')==4 and out.count('NeedDaemonReload=no')==4, 'production_not_stable')
    return out, os.stat('/run/oe-delivery-orgbravo.sock').st_ino

def read_package(path, expected):
    data = path.read_bytes()
    check(sha(data)==expected,'bad_release_digest')
    files = {}
    with tarfile.open(mode='r:',fileobj=BytesIO(data)) as tar:
        for item in tar:
            name = item.name
            check(item.isfile() and name not in files and name==str(Path(name)) and '..' not in Path(name).parts and
                  (name=='SHA256SUMS' or re.fullmatch(r'(api|config|oauth|deploy|orgbravo-runtime)/[a-zA-Z0-9_@./-]+',name)),
                  'invalid_package_path')
            files[name] = tar.extractfile(item).read()
    hashes = ''.join(sha(data)+'  '+name+'\n' for name,data in sorted(files.items()) if name!='SHA256SUMS')
    check(hashes.encode()==files['SHA256SUMS'],'bad_file_digest')
    check({k:v['appId'] for k,v in json.loads(files['config/applications.json']).items()}==APP, 'unexpected_app')
    return files

def render(files):
    units = {}
    for key,raw in files.items():
        if not key.startswith('deploy/') or not key.endswith(('.socket','.service','.timer')):
            continue
        name=Path(key).name
        check(name in UNITS and name not in units, 'unexpected_unit')
        data=raw.decode().replace('/etc/oceanengine-core','/etc/oe-shadow')
        if name.endswith('.service'):
            data=data.replace('[Service]\n','[Service]\nSlice=oecandidate.slice\nNice=10\nCPUWeight=15\nIOWeight=15\n')
        if name in ('oe-company-router.service','oe-company@.service','oe-control-orgbravo.service'):
            data=data.replace('[Service]\n','[Service]\nEnvironment=OE_CANDIDATE=1\n')
        if name=='oe-control-orgbravo.service':
            data=data.replace('Group=oe-q-orgbravo\nSupplementaryGroups=oe-control','Group=oe-control\nEnvironment=TMPDIR=/run')
            data=data.replace('RuntimeDirectoryMode=0710','RuntimeDirectoryMode=0700')
            data=data.replace(':/run/oe-delivery-orgbravo.sock',':/run/oe-control-orgbravo/projection.sock')
            check('Environment=OE_CONTROL_ENABLE=0\n' in data and 'Environment=TMPDIR=/run\n' in data
                  and ':/run/oe-control-orgbravo/projection.sock\n' in data and 'Group=oe-control\n' in data,
                  'invalid_shadow_control')
        if name=='oe-query-scope.service':
            check('ReadOnlyPaths=/var/lib/ads-daily\n' in data and
                  'ReadWritePaths=/var/lib/oceanengine-query/scope\n' in data, 'invalid_scope')
        if name=='oe-company-router.service':
            check('Environment=OE_QUERY_PORT=18775\n' in data,'invalid_port')
        check(not any(x in data for x in ('oe-delivery-', 'oe-q-orgbravo','gateway-enabled','owns-renewal',
                                      'ads-daily-refresh','OE_CONTROL_ENABLE=1','/etc/oceanengine-core')), 'legacy_dependency')
        units[name]=data.encode()
    check(units.keys()==UNITS,'missing_units')
    units[SLICE]=b'[Unit]\nDescription=Ocean Engine candidate workload\n[Slice]\nCPUWeight=15\nCPUQuota=55%\nMemoryHigh=440M\nMemoryMax=580M\nIOWeight=15\nTasksMax=192\n'
    return units

def read_policy():
    body=json.loads(AI.read_bytes())
    ids=body['collectionAccountIds']
    check(isinstance(ids,list) and len(ids)==len(set(ids))==304 and
          all(isinstance(i,str) and re.fullmatch('[1-9][0-9]{0,19}',i) for i in ids),'check_live_roster_change')
    policy=dict(collectionAccountIds=ids,controlAccountIds=[],actions=[],maxBudgetFen=0,maxBidFen=0)
    if body.get('oceanReadQuotas'):
        policy['oceanReadQuotas']=body['oceanReadQuotas']
    return json.dumps(policy,separators=(',',':')).encode()

def new(path,data,mode):
    with path.open('xb') as fp:
        fp.write(data)
        fp.flush()
        os.fchmod(fp.fileno(),mode)
        os.fsync(fp.fileno())

def folder(path,mode):
    path.mkdir(mode=mode)
    path.chmod(mode)

def install(path, digest):
    check(os.geteuid()==0,'root_required')
    os.umask(0o077)
    files=read_package(path,digest)
    units=render(files)
    policy=read_policy()
    before=origin()
    for name in [ROOT, CFG, SCOPE.parent, *(SYSTEM/u for u in units),
             *(Path('/run')/s for s in ['oe-control-orgbravo','oe-company-orgalpha','oe-company-orgbravo',
                                        'oe-core-grant-orgalpha.sock','oe-core-grant-orgbravo.sock'])]:
        check(not os.path.lexists(name), 'existing_path '+str(name))
    for name in NAMES:
        for lookup in (pwd.getpwnam,grp.getgrnam):
            try: lookup(name)
            except KeyError: continue
            raise SystemExit('existing_account '+name)
    current = {row.split()[0] for row in ctl('list-unit-files','--no-legend','--no-pager').splitlines() if row.strip()}
    check(not set(units).intersection(current),'existing_unit')
    for name in UNITS:
        check(not ctl('show','-p','FragmentPath','--value',name.replace('@.', '@candidate.')), 'active_unit '+name)
    check(not subprocess.check_output(['ss','-H','-lnt','sport = :18775']),'port_busy')
    check(os.access('/opt/ai-ocean-orgbravo-v2/runtime/v24.24.0/bin/node',os.X_OK),'runtime_not_found')
    conf=['u '+name+' - "Ocean Engine candidate" /nonexistent /usr/sbin/nologin' for name in NAMES]
    with tempfile.TemporaryDirectory(dir='/run') as tmp:
        for k,v in units.items(): new(Path(tmp)/k,v,0o644)
        subprocess.run(['systemd-analyze','verify','--man=no','--generators=no','--recursive-errors=no',
                        *[str(Path(tmp)/k) for k in units]],check=True)
    check(origin()==before,'production_changed')
    subprocess.run(['systemd-sysusers','--inline',*conf],check=True)
    folder(ROOT,0o755)
    folder(ROOT/'company-releases',0o755)
    release=ROOT/'company-releases'/digest[:24]
    folder(release,0o755)
    for name,data in sorted(files.items()):
        target=release/name
        d=release
        for part in Path(name).parts[:-1]:
            d=d/part
            if not d.exists(): folder(d,0o755)
        new(target,data,0o644)
    (ROOT/'company-current').symlink_to(release)
    folder(CFG,0o700)
    folder(CFG/'query',0o700)
    hashes={}
    for tenant in TENANTS:
        folder(CFG/tenant,0o700)
        new(CFG/tenant/'app.env',f'OE_TENANT={tenant}\nOE_APP_ID={APP[tenant]}\n'.encode(),0o600)
        key=secrets.token_hex(32).encode()
        hashes[tenant]=sha(key)
        new(CFG/'query'/(tenant+'.token'),key,0o600)
    new(CFG/'query'/'company-routes.json',json.dumps(hashes).encode(),0o600)
    new(CFG/'orgbravo'/'policy.json',policy,0o600)
    folder(SCOPE.parent,0o711)
    folder(SCOPE,0o750)
    os.chown(SCOPE,0,grp.getgrnam('oe-router').gr_gid)
    new(CFG/'units.json',json.dumps({k:sha(v) for k,v in units.items()}).encode(),0o600)
    for k,v in units.items(): new(SYSTEM/k,v,0o644)
    ctl('daemon-reload')
    check(origin()==before,'production_changed_after_reload')
    print(json.dumps(dict(installed=digest, units=len(units), enabled=False, started=False, ai_accounts=304)))
if __name__=='__main__':
    install(Path(sys.argv[1]),sys.argv[2])
