import json
import os
from pathlib import Path
import socket
import sys

sys.path.insert(0, str(Path.cwd() / "deploy"))
from project_grant import core, project, require_application


def serve(listener, tenant, app, folder):
    require_application(tenant, app)
    core.require(listener.family == socket.AF_UNIX and listener.type == socket.SOCK_STREAM)
    source = folder / "current.json"
    while True:
        try:
            channel, _ = listener.accept()
        except ConnectionAbortedError:
            continue
        with channel:
            try:
                channel.settimeout(0.15)
                core.private_dir(folder)
                payload = json.dumps(project(tenant, app, "core", source), separators=(",", ":")).encode("ascii")
                channel.sendall(payload)
                del payload
            except (ValueError, KeyError, TypeError, OSError, OverflowError, RecursionError):
                continue


def main():
    tenant, = sys.argv[1:]
    core.require(tenant == os.environ["OE_TENANT"])
    core.require(os.environ["LISTEN_PID"] == str(os.getpid()) and os.environ["LISTEN_FDS"] == "1")
    with socket.socket(fileno=3) as listener:
        core.require(listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1)
        core.require(listener.getsockname() == os.environ["OE_GRANT_SOCKET"])
        serve(listener, tenant, os.environ["OE_APP_ID"], Path("/run/oe-projection"))


if __name__ == "__main__":
    main()
