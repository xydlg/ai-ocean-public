"""从审定源码生成可复验的只读候选包，不执行安装或授权操作。"""
import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "oauth"))
from applications import require_application

FILES = """
config/applications.json config/orgbravo-runtime.json
api/ai/ad-detail-report.mjs api/ai/ad-switches.mjs api/ai/api-accounts.mjs api/ai/api-daily.mjs
api/ai/company-classification.mjs api/ai/oceanengine-api.mjs api/ai/report-service.mjs
api/applications.mjs api/candidate.mjs api/control-capacity.mjs api/control-evidence.mjs api/control-ledger.mjs api/control-policy.mjs
api/control-server.mjs api/control.mjs api/delivery.mjs api/gateway.mjs api/material.mjs
api/control-accounts.mjs api/control-directory.mjs api/control-project.mjs api/control-read.mjs
api/control-reconciliation.mjs api/control-sources.mjs api/directory/discovery.mjs api/directory/snapshot.mjs
api/managed-limits.mjs api/outbound.mjs api/query-grant.mjs api/query-json.mjs api/query-policy.mjs api/request-trace.mjs
api/router.mjs api/scope.mjs api/server.mjs api/orgbravo-runtime.mjs
oauth/applications.py oauth/core.py oauth/refresh.py
deploy/business_check.py deploy/project_grant.py deploy/scope.py
deploy/company/internal-query.version deploy/company/oe-company-router.service
deploy/company/oe-company@.service deploy/company/oe-control-orgbravo.service
deploy/query/oe-query-scope.service deploy/query/oe-query-scope.timer
deploy/query/oe-core-grant-orgalpha.socket deploy/query/oe-core-grant-orgalpha@.service
deploy/query/oe-core-grant-orgbravo.socket deploy/query/oe-core-grant-orgbravo@.service
""".split()


def read_at(root, name):
    path = root / name
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("只允许使用普通源文件")
    return path.read_bytes()


def inputs(source):
    files = {name: read_at(ROOT, name) for name in FILES}
    for tenant, record in json.loads(files["config/applications.json"]).items():
        require_application(tenant, record["appId"])
    runtime = json.loads(files["config/orgbravo-runtime.json"])
    for name, digest in runtime.items():
        if not re.fullmatch(r"src/(?:orgbravo|observation|simple)/[a-z0-9-]+\.mjs", name):
            raise ValueError("企业乙运行模块路径无效")
        data = read_at(source, name)
        if name == "src/observation/company-classification.mjs":
            if sha256(data).hexdigest() == digest["source"]:
                data = re.sub(rb"^  \['[^'\n]+','(?!orgbravo')[a-z]+'\],\n", b"", data, flags=re.MULTILINE)
            digest = digest["center"]
        if sha256(data).hexdigest() != digest:
            raise ValueError(f"企业乙运行模块与审定版本不一致 {name}")
        files["orgbravo-runtime/" + name] = data
    for name, data in files.items():
        if name.endswith(".py"):
            compile(data, name, "exec")
        elif name.endswith(".json"):
            json.loads(data)
    files["SHA256SUMS"] = "".join(
        f"{sha256(data).hexdigest()}  {name}\n" for name, data in sorted(files.items())).encode()
    return files


def produce(destination, source):
    files = inputs(source)
    with tempfile.TemporaryDirectory(dir=destination.parent) as work:
        archive = Path(work) / "candidate.tar"
        with tarfile.open(archive, "x", format=tarfile.USTAR_FORMAT) as bundle:
            for name, data in sorted(files.items()):
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o644
                bundle.addfile(entry, BytesIO(data))
        with tarfile.open(archive, "r:") as bundle:
            if bundle.getnames() != sorted(files):
                raise ValueError("候选包文件清单不符")
            for member in bundle:
                if not member.isfile() or bundle.extractfile(member).read() != files[member.name]:
                    raise ValueError("候选包内容校验失败")
        digest = sha256(archive.read_bytes()).hexdigest()
        os.link(archive, destination)
    return {"sha256": digest, "files": len(files) - 1, "controlEnabled": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ai-source", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(produce(args.out, args.ai_source.resolve(strict=True))))
    except (OSError, SyntaxError, ValueError) as exc:
        parser.exit(1, f"候选包创建失败，{exc}\n")
