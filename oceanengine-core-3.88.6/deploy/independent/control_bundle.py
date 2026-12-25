import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
ENTRIES = ("core/api/control-server.mjs", "gateway/src/orgalpha/read-service.mjs")
DEPENDENCY = re.compile(r"""(?:from\s*|import\s*\(?\s*)['"](\.{1,2}/[^'?"]+)['"]""")


def sources():
    runtime = json.loads((ROOT / "config/orgbravo-runtime.json").read_bytes())
    pending = list(ENTRIES) + ["core/orgbravo-runtime/" + name for name in runtime]
    entries = {}
    while pending:
        name = pending.pop()
        if name in entries:
            continue
        if not re.fullmatch(r"(?:core/(?:api|config|orgbravo-runtime)|gateway/src)/[a-zA-Z0-9_./-]+\.(?:mjs|json)", name):
            raise ValueError("网关引用了非运行依赖 " + name)
        path = ROOT / name.removeprefix("core/")
        if path.resolve(strict=True) != path or not path.is_relative_to(ROOT):
            raise ValueError("网关源路径异常 " + name)
        data = path.read_bytes()
        if name.startswith("core/orgbravo-runtime/"):
            ref = runtime[name.removeprefix("core/orgbravo-runtime/")]
            if sha256(data).hexdigest() != (ref if isinstance(ref, str) else ref["center"]):
                raise ValueError("运行模块摘要不匹配 " + name)
        entries[name] = data
        if name.endswith(".mjs"):
            for dep in DEPENDENCY.findall(data.decode()):
                pending.append(os.path.normpath(os.path.join(os.path.dirname(name), dep)))
    return entries


def build(dest):
    items = sources()
    items["control-build.json"] = (json.dumps(dict(build="3.88.6", entries=ENTRIES), sort_keys=True) + "\n").encode()
    items["SHA256SUMS"] = "".join(sha256(data).hexdigest() + "  " + name + "\n"
                                   for name, data in sorted(items.items())).encode()
    with TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        for name, data in items.items():
            file = root/name
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_bytes(data)
        subprocess.run(["node", "--input-type=module", "-e",
                        "import './core/api/control-server.mjs'; import './gateway/src/orgalpha/read-service.mjs';"
                        "import {loadRuntime} from './core/api/orgbravo-runtime.mjs';"
                        "await loadRuntime(new URL('./core/orgbravo-runtime/',import.meta.url),{deployed:true});"],
                       cwd=root, timeout=30, check=True)
    with tarfile.open(dest, "x:", format=tarfile.USTAR_FORMAT) as archive:
        for name, data in sorted(items.items()):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            archive.addfile(info, BytesIO(data))
    with tarfile.open(dest, "r:") as archive:
        if {entry.name: archive.extractfile(entry).read() for entry in archive} != items:
            raise ValueError("双网关归档校验失败")
    print(json.dumps(dict(files=len(items), sha256=sha256(dest.read_bytes()).hexdigest())))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    build(parser.parse_args().output)
