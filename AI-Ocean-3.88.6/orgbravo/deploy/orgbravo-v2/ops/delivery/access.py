import datetime as dt
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

APPLICATION = "9000000000000102"


def require(condition):
    if not condition:
        raise ValueError()


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def current(source):
    with source.open("rb") as stream:
        raw = stream.read(16385)
    require(0 < len(raw) <= 16384)
    value = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique)
    require(isinstance(value, dict) and value.get("business") == "orgbravo")
    require(str(value["_app_id"]) == APPLICATION and not {"tenant", "gateway_token"}.intersection(value))
    token = value["access_token"]
    require(isinstance(token, str) and re.fullmatch(r"[!-~]{10,1024}", token))
    saved = dt.datetime.fromisoformat(value["_saved_at"])
    duration = value["expires_in"]
    require(saved.tzinfo is not None and type(duration) is int and duration > 0)
    issued = int(saved.timestamp() * 1000)
    expires = issued + duration * 1000
    now = time.time_ns() // 1_000_000
    require(0 < issued <= now and now + 30_000 < expires <= 8_640_000_000_000_000)
    return {"app_id": APPLICATION, "access_token": token, "access_token_expires_at": expires}


if __name__ == "__main__":
    try:
        require(stat.S_ISSOCK(os.fstat(1).st_mode))
        data = current(Path(os.environ["CREDENTIALS_DIRECTORY"]) / "orgbravo")
        sys.stdout.buffer.write(json.dumps(data, separators=(",", ":")).encode("ascii"))
        sys.stdout.buffer.flush()
    except (OSError, KeyError, TypeError, ValueError, OverflowError, RecursionError):
        sys.exit(1)
