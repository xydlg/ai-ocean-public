from pathlib import Path
import argparse
import json
import re
import hashlib

ROOT = Path(__file__).resolve().parents[1]
CORE = ROOT / 'core'
PROFILES = ('orgbravo', 'orgalpha')
SLOT = re.compile(r'@@([a-zA-Z]+)@@')


def render(source, tenant, tokens):
    active = None
    result = []
    for line in source.splitlines(keepends=True):
        tag = line.rstrip('\r\n')
        if tag in ('@@orgbravo@@', '@@orgalpha@@'):
            if active is not None:
                raise ValueError('项目条件不可嵌套')
            active = tag[2:-2]
        elif tag == '@@end@@':
            if active is None:
                raise ValueError('缺少项目条件')
            active = None
        elif active is None or active == tenant:
            result.append(SLOT.sub(lambda m: tokens[m[1]], line))
    if active is not None:
        raise ValueError('项目条件未结束')
    return ''.join(result).encode()


def release_build(path):
    build = re.search(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$", path.read_text(), re.M)
    if not build:
        raise ValueError(f'{path} 构建号无效')
    return build[1]


def project(tenant):
    settings = json.loads((ROOT / 'profiles' / (tenant + '.json')).read_text())
    build = release_build(CORE / 'src/company/version.mjs')
    tokens = dict(settings, tenant=tenant, Tenant=tenant.title(), TENANT=tenant.upper(),
                  releaseBuild=build, releaseVersion=build.rsplit('.', 1)[0])
    for f in sorted(CORE.rglob('*')):
        if not f.is_file():
            continue
        rel = f.relative_to(CORE).as_posix().replace('/company/', '/' + tenant + '/')
        rel = rel.replace('deploy/company-v2/', f'deploy/{tenant}-v2/')
        data = f.read_bytes()
        if rel.endswith('.in'):
            rel = rel[:-3]
            data = render(data.decode(), tenant, tokens)
            if b'@@' in data:
                raise ValueError(rel)
        yield ROOT / tenant / rel, data


def materialize(check):
    changed = []
    pool = set()
    expected = {}
    for tenant in PROFILES:
        fingerprint = hashlib.sha256()
        for f, data in project(tenant):
            rel = f.relative_to(ROOT).as_posix()
            if f in pool or f.resolve() != f or f.exists() and f.stat().st_nlink != 1:
                raise ValueError(rel)
            pool.add(f)
            digest = hashlib.sha256(data).hexdigest()
            fingerprint.update((rel + '\0' + digest + '\n').encode())
            expected[rel] = digest
            if f.exists() and f.read_bytes() == data:
                continue
            if f.exists() and previous.get(rel) != hashlib.sha256(f.read_bytes()).hexdigest():
                raise ValueError('本地修改尚未合入核心 ' + rel)
            changed.append((f, data))
        print(tenant, len(expected) // (PROFILES.index(tenant) + 1), fingerprint.hexdigest())
    if check and (changed or expected != previous):
        raise ValueError('共用代码和构建目录不一致')
    if not check:
        for f, data in changed:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(data)
        inventory.write_text(json.dumps(expected, ensure_ascii=False, indent=2) + '\n')


inventory = ROOT / 'profiles' / 'generated.json'
previous = json.loads(inventory.read_text()) if inventory.is_file() else {}
if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    materialize(parser.parse_args().check)
