from pathlib import Path
from compose import CORE, ROOT, SLOT, PROFILES, materialize, release_build
import argparse
import gzip
import io
import hashlib
import json
import re
import subprocess
import tarfile

DEPLOY = ROOT / 'profiles/production'
IMPORTS = re.compile(r"""(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"](\.{1,2}/[^'"?]+\.m?js)['"]""")
CLIENT_ONLY = {'desktop-browser','client','managed','creation-client','client-analysis','read-service','control-execution','writer','spi','creation-driver'}


def build(company, dest):
    output = dest / company / 'Center'
    output.mkdir(parents=True)
    patches = json.loads((DEPLOY / 'center.json').read_text())
    policy = DEPLOY / company / 'gateway-client.json'
    if policy.exists():
        patches.update(json.loads(policy.read_text()))
    settings = json.loads((ROOT / 'profiles' / (company + '.json')).read_text())
    tokens = dict(settings, tenant=company, Tenant=company.title(), TENANT=company.upper())
    expand = lambda s: SLOT.sub(lambda m: tokens[m[1]], s)
    manifest = json.loads((DEPLOY / company / 'files.json').read_text())
    todo = set(manifest)
    done = set()
    while todo:
        name = todo.pop()
        if name in done:
            continue
        done.add(name)
        path = DEPLOY / company / name
        if not path.is_file():
            path = ROOT / company / name
        if path.resolve() != path or not path.is_file() or not path.is_relative_to(ROOT) or path.stem in CLIENT_ONLY:
            raise RuntimeError(name)
        body = path.read_text()
        for pattern, replacement in patches.get(path.name, ()):
            key = expand(pattern)
            if not key or body.count(key) != 1:
                raise RuntimeError(name + ' 需要重新核对生产配置')
            body = body.replace(key, expand(replacement))
        file = output / name
        file.parent.mkdir(parents=True, exist_ok=True)
        if file.suffix == '.mjs':
            for dep in IMPORTS.findall(body):
                child = (file.parent / dep).resolve().relative_to(output).as_posix()
                if name == 'src/runtime/private-db.mjs' and child == 'src/personal/storage.mjs' and "process.platform" in body:
                    continue
                todo.add(child)
        file.write_text(body)
        file.chmod(0o644)
    tree = sorted((name,hashlib.sha256((output/name).read_bytes()).hexdigest()) for name in done)
    digest = hashlib.sha256(''.join(n+'\0'+h+'\n' for n,h in tree).encode()).hexdigest()
    (output.parent/'digest').write_text(digest+'\n')
    server = output / 'src' / company / 'server.mjs'
    subprocess.run(['node','--input-type=module','-e',
        "await Promise.all(process.argv.slice(2).map(p=>import(p)))","--","validate",
        *[str(output/name) for name in sorted(done) if name.startswith('src/') and name.endswith('.mjs')]],check=True)
    version = json.loads(subprocess.check_output(['node',server,'--version']))
    expected = release_build(CORE / 'src/company/center-version.mjs')
    if version != dict(version=expected.rsplit('.', 1)[0],build=expected,protocol='2.0'):
        raise RuntimeError(version)
    content = io.BytesIO()
    with tarfile.open(fileobj=content,mode='w',format=tarfile.USTAR_FORMAT) as tar:
        for name,_ in tree:
            data = (output/name).read_bytes()
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o644
            tar.addfile(entry,io.BytesIO(data))
    (output.parent/'center.tgz').write_bytes(gzip.compress(content.getvalue(),mtime=0))
    print('Center',company, len(tree), digest, '新增依赖', sorted(done-set(manifest)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('destination',type=Path)
    parser.add_argument('--company',choices=PROFILES)
    args = parser.parse_args()
    materialize(True)
    for tenant in (args.company,) if args.company else PROFILES:
        build(tenant,args.destination.resolve())
