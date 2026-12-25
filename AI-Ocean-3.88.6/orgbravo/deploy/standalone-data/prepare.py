"""Prepare the standalone gateway's two read-only credentials under /run."""

import os
from pathlib import Path
import re
import stat
import tempfile


REPORT_BASE = b"https://center.example.invalid/bridge/public/api/oceanengine/v2"


class StartupError(Exception):
    pass


def read_credential(directory, name, minimum, maximum):
    try:
        fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise StartupError(f"Invalid systemd credential: {name}")
            # Allow a final LF or CRLF. One extra byte detects overlong input.
            value = handle.read(maximum + 3)
    except OSError:
        raise StartupError(f"Systemd credential unavailable: {name}") from None

    match = re.fullmatch(rb"([!-~]+)(?:\r?\n)?", value)
    if match is None or not minimum <= len(match[1]) <= maximum:
        raise StartupError(f"Invalid systemd credential: {name}")
    return match[1]


def write_private(path, content):
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), 0o400)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def prepare():
    runtime = Path(os.environ["RUNTIME_DIRECTORY"])
    credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
    if not runtime.is_absolute() or not credentials.is_absolute():
        raise StartupError("Systemd directories must use absolute paths")
    info = runtime.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise StartupError("Runtime directory must belong to the service user and have mode 0700")

    query_token = read_credential(credentials, "query-token", 32, 512)
    order_token = read_credential(credentials, "order-token", 1, 4096)
    write_private(runtime / "report.env",
                  b"ORGALPHA_REPORT_BASE_URL=" + REPORT_BASE + b"\nORGALPHA_REPORT_TOKEN=" + query_token + b"\n")
    write_private(runtime / "orgbravo-orders.token", order_token + b"\n")


def main():
    os.umask(0o077)
    try:
        prepare()
    except StartupError as error:
        raise SystemExit(f"AI-Ocean data startup blocked: {error}") from None
    except KeyError as error:
        raise SystemExit(f"AI-Ocean data startup blocked: missing systemd setting {error}") from None
    except OSError as error:
        raise SystemExit(f"AI-Ocean data startup blocked: could not prepare private files (errno {error.errno})") from None


if __name__ == "__main__":
    main()
