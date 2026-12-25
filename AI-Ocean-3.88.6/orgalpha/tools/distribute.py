from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
import hashlib,sys,shutil,stat,re
root=Path(__file__).resolve().parents[1]
base=Path(sys.argv[1]).resolve()
binary=Path(sys.argv[2]).resolve()
release=Path(sys.argv[3]).resolve()
version_file=Path('src/orgalpha/version.mjs')
version_source=(root/version_file).read_text()
build=re.search(r"^export const releaseBuild = '(\d+\.\d+\.\d+)';$",version_source,re.M)
if not build or any((base/kind/version_file).read_text()!=version_source for kind in ('Desktop','Demo','Center')):
    raise ValueError('企业甲构建号无效或各分发包版本不一致')
version=build[1]
release.mkdir(mode=0o700,parents=True,exist_ok=False)
def validate(path):
    if path.is_symlink() or path.suffix in ('.sqlite','.db','.key','.pem','.log','.p12','.pyc') or path.name in ('client.json','device.json','config.json','collection.json'):
        raise ValueError(path.name)
def pack(folder,name):
    target=release/f'Orgalpha-{version}-{name}.zip'
    with ZipFile(target,'x',ZIP_DEFLATED,compresslevel=6) as z:
        for path in sorted(folder.rglob('*')):
            rel=path.relative_to(folder)
            if rel == Path('tools/baseline.py'):continue
            if any(p.startswith('.') or p in ('node_modules','__pycache__') for p in rel.parts):continue
            validate(path)
            if not path.is_file():continue
            z.write(path,(Path(folder.name)/rel).as_posix())
for kind in ('Desktop','Demo','Center'):pack(base/kind,kind)
pack(root,'Source')
for p in [binary/'Mac'/f'Orgalpha-{version}-macOS-arm64.zip',binary/f'Orgalpha-{version}-Windows-x64.zip']:
    shutil.copyfile(p,release/p.name)
checks=[]
for p in sorted(release.glob('*.zip')):
    with ZipFile(p) as z:
        assert z.testzip() is None
        assert len(z.namelist())==len(set(z.namelist()))
        for item in z.infolist():
            name=Path(item.filename)
            validate(name)
            if name.is_absolute() or '..' in name.parts or stat.S_ISLNK(item.external_attr>>16):raise ValueError(name)
        print(p.name,len(z.namelist()),p.stat().st_size)
    checks.append(hashlib.sha256(p.read_bytes()).hexdigest()+'  '+p.name)
(release/'SHA256SUMS.txt').write_text('\n'.join(checks)+'\n')
