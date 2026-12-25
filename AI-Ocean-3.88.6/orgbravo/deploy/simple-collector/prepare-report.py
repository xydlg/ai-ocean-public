"""Adapt a systemd-managed read-only query credential for the existing client."""
import os
import re
import tempfile
from pathlib import Path

source = Path(os.environ["CREDENTIALS_DIRECTORY"]) / "query-token"
with source.open("rb") as handle:
    token = handle.read(1024).strip()
if not re.fullmatch(rb"[!-~]{32,512}", token):
    raise SystemExit("Invalid read-only report credential")
folder = Path(os.environ["RUNTIME_DIRECTORY"])
fd, temporary = tempfile.mkstemp(prefix=".report-", dir=folder)
try:
    with os.fdopen(fd, "wb") as handle:
        os.fchmod(handle.fileno(), 0o400)
        handle.write(b"ORGALPHA_REPORT_BASE_URL=https://center.example.invalid/bridge/public/api/oceanengine/v2\n")
        handle.write(b"ORGALPHA_REPORT_TOKEN=" + token + b"\n")
    os.replace(temporary, folder / "report.env")
finally:
    Path(temporary).unlink(missing_ok=True)
