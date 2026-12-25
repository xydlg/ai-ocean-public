import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[2]
PATTERNS = ("api/**/*.mjs", "config/applications.json", "config/orgbravo-runtime.json",
            "oauth/*.mjs", "oauth/*.py", "orgbravo-runtime/src/**/*.mjs",
            "orgalpha-runtime/**/*.mjs", "orgalpha-runtime/**/*.py",
            "deploy/project_grant.py", "deploy/query/oe-core-grant-*.socket",
            "deploy/independent/*.py", "deploy/independent/*.service", "deploy/independent/*.timer")
REQUIRED = {"api/server.mjs", "api/control-server.mjs", "api/router.mjs",
            "oauth/core.py", "oauth/start.mjs", "oauth/activate.py", "deploy/project_grant.py",
            "deploy/independent/oe-auth-renew@.service", "deploy/independent/oe-auth-check@.service",
            "deploy/independent/oe-auth-verify@.service", "deploy/independent/verify_delivery.py"}
FINAL = {"api/library/server.mjs", "api/library/upload.mjs", "api/directory/sync.mjs",
         "deploy/independent/report_scope.py", "deploy/independent/oe-material-orgalpha.service",
         "deploy/independent/oe-directory@.timer", "orgalpha-runtime/src/orgalpha/read-service.mjs"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def files(bootstrap):
    entries = {}
    for pattern in PATTERNS:
        for p in sorted(ROOT.glob(pattern)):
            name = p.relative_to(ROOT).as_posix()
            if bootstrap and name.startswith(("api/library/", "api/directory/", "orgalpha-runtime/")):
                continue
            if bootstrap and name.startswith("deploy/independent/") and not p.name.startswith(
                    ("oe-auth-", "oe-core-grant-", "handoff.", "verify_delivery.")):
                continue
            if name.endswith((".test.mjs", "/bundle.py")):
                continue
            if p.resolve() != p or not p.is_file() or not name.isascii() or any(c.isspace() for c in name):
                raise ValueError("unsupported source: " + name)
            data = p.read_bytes()
            if name.endswith(".py"):
                compile(data, name, "exec")
            if name.endswith(".mjs"):
                subprocess.run(["node", "--check", "--input-type=module"], input=data, check=True)
            entries[name] = data
    missing = (REQUIRED | (set() if bootstrap else FINAL)) - entries.keys()
    if missing:
        raise ValueError("missing: " + str(sorted(missing)))
    for path, ref in json.loads(entries["config/orgbravo-runtime.json"]).items():
        if sha(entries["orgbravo-runtime/" + path]) != (ref if isinstance(ref, str) else ref["center"]):
            raise ValueError("unverified runtime: " + path)
    entries["SHA256SUMS"] = "".join(sha(data) + "  " + n + "\n" for n, data in sorted(entries.items())).encode()
    return entries


def build(out, bootstrap):
    entries = files(bootstrap)
    with tarfile.open(out, "x", format=tarfile.USTAR_FORMAT) as package:
        for name, raw in sorted(entries.items()):
            info = tarfile.TarInfo(name)
            info.size = len(raw)
            info.mode = 0o644
            package.addfile(info, io.BytesIO(raw))
    with tarfile.open(out, "r") as package:
        if {m.name: package.extractfile(m).read() for m in package} != entries:
            raise ValueError("package content changed")
    print(json.dumps({"files": len(entries) - 1, "sha256": sha(out.read_bytes()), "bootstrap": bootstrap}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--bootstrap", action="store_true")
    args = parser.parse_args()
    build(args.output, args.bootstrap)
