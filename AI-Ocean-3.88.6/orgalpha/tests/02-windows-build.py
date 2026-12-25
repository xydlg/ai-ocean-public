from hashlib import sha256
from pathlib import Path
from struct import unpack_from
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
VERSION = subprocess.check_output(
    ['node', '--input-type=module', '-e', "import {releaseBuild} from './src/orgalpha/version.mjs'; console.log(releaseBuild)"],
    cwd=ROOT, text=True).strip()
WORK = ROOT.parents[1] / 'outputs' / (VERSION.rsplit('.', 1)[0] + '-dev') / 'orgalpha/release/windows'
TITLE = f'企业甲投放工作台 {VERSION}'
EXPECTED = '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'


def digest_of(stream):
    digest = sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(block)
    return digest.hexdigest()


def inspect_exe(data):
    pe, = unpack_from('<I', data, 60)
    machine, sections = unpack_from('<HH', data, pe + 4)
    assert machine == 0x8664 and unpack_from('<H', data, pe + 24)[0] == 0x20b
    size, = unpack_from('<H', data, pe + 20)
    address, length = unpack_from('<II', data, pe + 152)
    for n in range(sections):
        offset = pe + 24 + size + n * 40
        if data[offset:offset + 5] == b'.rsrc':
            assert unpack_from('<I', data, offset + 12)[0] == address
            start, = unpack_from('<I', data, offset + 20)
            break
    else:
        raise AssertionError('未找到 Windows 资源段')
    section = data[start:start + length]

    def directory(pos):
        count, = unpack_from('<H', section, pos + 14)
        result = {}
        for index in range(count):
            key, at = unpack_from('<II', section, pos + 16 + index * 8)
            if at & 0x80000000:
                result[key] = directory(at & 0x7fffffff)
            else:
                base, count_bytes = unpack_from('<II', section, at)
                assert address <= base < base + count_bytes <= address + length
                result[key] = section[base - address:base - address + count_bytes]
        return result

    resources = directory(0)
    icons = resources[3]
    assert len(icons) == 5
    group = resources[14][1][0x804]
    assert unpack_from('<3H', group) == (0, 1, len(icons))
    for index, side in enumerate([16, 32, 64, 128, 256]):
        size, image = unpack_from('<IH', group, 6 + index * 14 + 8)
        png = icons[image][0x804]
        assert len(png) == size and unpack_from('>II', png, 16) == (side, side)
    version = resources[16][1][0x804]
    assert unpack_from('<H', version)[0] == len(version)
    assert '企业甲投放工作台'.encode('utf-16-le') in version
    assert VERSION.encode('utf-16-le') in version
    assert b'AiOcean.Orgalpha.Workbench' in resources[24][1][0]


def run():
    WORK.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='repro-', dir=WORK) as temp:
        folder = Path(temp)
        desktop = folder / 'Desktop'
        subprocess.run([sys.executable, 'tools/pack.py', folder, 'Desktop'], cwd=ROOT, check=True)
        packed = folder / 'Desktop.zip'
        with ZipFile(packed, 'w') as archive:
            for path in sorted(desktop.rglob('*'), reverse=True):
                if path.is_file():
                    archive.write(path, path.relative_to(folder))
        a, b = folder / 'a.zip', folder / 'b.zip'
        build = [sys.executable, 'tools/windows.py']
        approved = sha256(packed.read_bytes()).hexdigest()
        subprocess.run([*build, desktop, a], cwd=ROOT, check=True)
        subprocess.run([*build, '--desktop', packed, '--output', b], cwd=ROOT, check=True)
        with a.open('rb') as first, b.open('rb') as second:
            digest = digest_of(first)
            assert digest == digest_of(second)
        with ZipFile(a) as archive:
            assert archive.testzip() is None
            assert all(item.date_time == (2026, 12, 17, 0, 0, 0) for item in archive.infolist())
            assert all(name.startswith(TITLE + '/') for name in archive.namelist())
            with archive.open(TITLE + '/app/runtime/win-x64/node.exe') as runtime:
                assert digest_of(runtime) == EXPECTED
            inspect_exe(archive.read(TITLE + '/企业甲投放工作台.exe'))
        with ZipFile(packed, 'a') as archive:
            archive.writestr('Desktop/../client.json', '{}')
        result = subprocess.run([*build, packed, folder / 'bad.zip'], cwd=ROOT, capture_output=True)
        assert result.returncode and '异常文件' in result.stderr.decode() and not (folder / 'bad.zip').exists(), result.stderr
        assert not (folder / 'client.json').exists()
        result = subprocess.run([*build, packed, folder / 'bad.zip', '--desktop-sha256', approved], cwd=ROOT, capture_output=True)
        assert result.returncode and '摘要' in result.stderr.decode() and not (folder / 'bad.zip').exists(), result.stderr
        (desktop / 'src/orgalpha/client-config.mjs').write_text('export const name = "其他企业";')
        result = subprocess.run([*build, desktop, folder / 'bad.zip'], cwd=ROOT, capture_output=True)
        assert result.returncode and '不一致' in result.stderr.decode() and not (folder / 'bad.zip').exists(), result.stderr
        if sys.argv[1:] == ['--save']:
            with a.open('rb') as src, (WORK / f'Orgalpha-{VERSION}-Windows-x64.zip').open('xb') as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
        print('Windows 目录与 ZIP 构建一致，资源、运行时及异常输入检查通过', digest)


if __name__ == '__main__':
    run()
