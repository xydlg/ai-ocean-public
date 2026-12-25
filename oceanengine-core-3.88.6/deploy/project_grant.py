"""为一次本机连接交付中台签发的只读访问凭据。"""
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "oauth"))
import core
from applications import require_application


def versioned_project(tenant, app, mode, source):
    require_application(tenant, app)
    core.require(mode == "core")
    raw = core.credential_bytes(source, core.r.SIZE_LIMIT)
    record = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=core.r.unique_keys)
    now = core.r.milliseconds()
    core.require(isinstance(record, dict))
    core.require(record.keys() == {"app_id", "access_token", "access_token_expires_at"})
    require_application(tenant, record["app_id"])
    core.require(re.fullmatch(r"[!-~]{10,1024}", record["access_token"]))
    expiry = record["access_token_expires_at"]
    core.require(type(expiry) is int and now + 30_000 < expiry <= core.MAX_TIMESTAMP_MS)
    return record, core.delivery_version(tenant, record)


def project(tenant, app, mode, source):
    return versioned_project(tenant, app, mode, source)[0]


def main():
    try:
        core.require(stat.S_ISSOCK(os.fstat(1).st_mode))
        tenant, mode = sys.argv[1:]
        core.require(tenant == os.environ["OE_TENANT"] and mode == "core")
        source = Path(os.environ["CREDENTIALS_DIRECTORY"]) / "source"
        with socket.socket(fileno=os.dup(1)) as channel:
            core.require(channel.family == socket.AF_UNIX and channel.type == socket.SOCK_STREAM)
            data = project(tenant, os.environ["OE_APP_ID"], mode, source)
            channel.sendall(json.dumps(data, separators=(",", ":")).encode("ascii"))
    except (ValueError, KeyError, TypeError, OSError, OverflowError, RecursionError):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
