import configparser
from datetime import datetime, timezone
import json
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "oauth"))
import core

SCRIPT = ROOT / "deploy/project_grant.py"
APPS = {tenant: entry["appId"] for tenant, entry in json.loads(
    (ROOT / "config/applications.json").read_bytes()).items()}


def unit(tenant, suffix, section):
    parser = configparser.ConfigParser(interpolation=None)
    path = ROOT / "deploy/query" / f"oe-core-grant-{tenant}{suffix}"
    parser.read_string(path.read_text())
    return parser[section]


class Projection(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name).resolve()
        self.source = self.folder / "source"
        self.issued = int(time.time()) - 30

    def legacy(self, tenant):
        record = dict(business=tenant, _app_id=int(APPS[tenant]),
                      _saved_at=datetime.fromtimestamp(self.issued, timezone.utc).isoformat(),
                      access_token="offline-access-" + tenant, refresh_token="never-delivered-" + tenant,
                      expires_in=7200, refresh_token_expires_in=604800)
        if tenant == "orgalpha":
            record["access_token_expires_at"] = (self.issued + 7200) * 1000 + 910
        return record

    def migrated(self, tenant, record):
        now = int(time.time() * 1000)
        return core.projection(core.legacy_grant(tenant, APPS[tenant], record, now), now)

    def replace(self, record):
        fresh = self.folder / "next"
        fresh.touch(mode=0o600)
        fresh.write_text(record if isinstance(record, str) else json.dumps(record))
        fresh.replace(self.source)

    def environment(self, tenant):
        return dict(CREDENTIALS_DIRECTORY=str(self.folder), OE_TENANT=tenant, OE_APP_ID=APPS[tenant])

    def request(self, tenant, *args, env=None, refused=False):
        reader, writer = socket.socketpair()
        with reader, writer:
            process = subprocess.run([sys.executable, "-ISB", SCRIPT, tenant, *args],
                                     stdin=writer, stdout=writer, stderr=subprocess.PIPE, cwd=self.folder,
                                     env=self.environment(tenant) if env is None else env, timeout=5)
            writer.close()
            reader.settimeout(2)
            with reader.makefile("rb") as stream:
                raw = stream.read(16385)
        self.assertEqual(process.stderr, b"")
        self.assertEqual(process.returncode, int(refused))
        if refused:
            self.assertEqual(raw, b"")
            return
        self.assertLessEqual(len(raw), 16384)
        self.assertNotIn(b"never-delivered-", raw)
        return json.loads(raw)

    def test_socket_ownership_and_live_projection(self):
        for tenant, app in APPS.items():
            with self.subTest(tenant=tenant):
                endpoint = unit(tenant, ".socket", "Socket")
                self.assertTrue(endpoint.getboolean("Accept"))
                self.assertEqual(endpoint["ListenStream"], f"/run/oe-core-grant-{tenant}.sock")
                self.assertEqual(endpoint["SocketUser"], "oe-report-" + tenant)
                if tenant == "orgbravo":
                    self.assertEqual(endpoint["SocketGroup"], "oe-control")
                    self.assertEqual(endpoint["SocketMode"], "0660")
                else:
                    self.assertNotIn("SocketGroup", endpoint)
                    self.assertEqual(endpoint["SocketMode"], "0600")
                service = unit(tenant, "@.service", "Service")
                self.assertTrue(service.getboolean("DynamicUser"))
                self.assertTrue(service.getboolean("PrivateNetwork"))
                self.assertEqual(service["StandardInput"], "socket")
                self.assertEqual(service["StandardOutput"], "inherit")
                self.assertEqual(service["EnvironmentFile"], f"/etc/oceanengine-core/{tenant}/app.env")
                self.assertEqual(service["LoadCredential"], f"source:/var/lib/oe-auth-{tenant}/.delivery/current.json")
                command = shlex.split(service["ExecStart"])
                self.assertEqual(command, ["/usr/bin/python3", "-ISB",
                                           "/opt/oceanengine-core/company-current/deploy/project_grant.py",
                                           tenant, "core"])
                record = self.migrated(tenant, self.legacy(tenant))
                for token in (record["access_token"], "offline-rotated-" + tenant):
                    self.replace(record | {"access_token": token})
                    self.assertEqual(self.request(*command[-2:]),
                                     dict(app_id=app, access_token=token,
                                          access_token_expires_at=(self.issued + 7200) * 1000))

    def test_node_reader_accepts_projected_stream(self):
        path = self.folder / "report.sock"
        script = ("import {readProjection} from './api/delivery.mjs'; "
                  "const data = await readProjection(process.argv[1], process.argv[2]); "
                  "process.stdout.write(JSON.stringify(data));")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(str(path))
            server.listen(1)
            server.settimeout(5)
            for tenant, app in APPS.items():
                record = self.migrated(tenant, self.legacy(tenant))
                self.replace(record)
                with subprocess.Popen(["node", "--input-type=module", "-e", script, path, app],
                                      cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as node:
                    channel, _ = server.accept()
                    with channel:
                        subprocess.run([sys.executable, "-ISB", SCRIPT, tenant, "core"],
                                       stdin=channel, stdout=channel, cwd=self.folder,
                                       env=self.environment(tenant), timeout=5, check=True)
                    out, err = node.communicate(timeout=5)
                    self.assertEqual(node.returncode, 0, err)
                    self.assertEqual(json.loads(out), dict(app_id=app, access_token=record["access_token"],
                                                           access_token_expires_at=(self.issued + 7200) * 1000))

    def test_only_selected_format_is_accepted(self):
        for tenant in APPS:
            with self.subTest(tenant=tenant):
                self.replace(self.legacy(tenant))
                self.request(tenant, "core", refused=True)
                self.request(tenant, refused=True)
                self.request(tenant, "auto", refused=True)
                self.request(tenant, "ads-daily", refused=True)
                data = self.migrated(tenant, self.legacy(tenant))
                self.replace(data)
                self.request(tenant, "ads-daily", refused=True)
                self.assertEqual(self.request(tenant, "core"), data)
                for change in (dict(refresh_token="never-delivered-extra"), dict(app_id="1"),
                               dict(access_token_expires_at=self.issued * 1000), dict(access_token="bad token")):
                    self.replace(data | change)
                    self.request(tenant, "core", refused=True)

    def test_wrong_binding_or_stale_snapshot_returns_no_bytes(self):
        tenant = "orgbravo"
        record = self.legacy(tenant)
        self.replace(self.migrated(tenant, record))
        env = self.environment(tenant)
        for other in (env | dict(OE_TENANT="orgalpha"), env | dict(OE_APP_ID=APPS["orgalpha"]),
                      env | dict(OE_APP_ID="9000000000000199"), dict(CREDENTIALS_DIRECTORY=str(self.folder))):
            self.request(tenant, "core", env=other, refused=True)
        for change in (dict(business="orgalpha"), dict(_app_id=APPS["orgalpha"]),
                       dict(expires_in=1), dict(expires_in=45), dict(refresh_token_expires_in=1)):
            if change.get("expires_in") == 45:
                self.replace(self.migrated(tenant, record | change))
                self.request(tenant, "core", refused=True)
            else:
                with self.assertRaises(ValueError):
                    self.migrated(tenant, record | change)
            self.replace(record | change)
            self.request(tenant, "core", refused=True)
            self.request(tenant, "ads-daily", refused=True)
        self.replace('{"business":"orgbravo",' + json.dumps(record)[1:])
        self.request(tenant, "core", refused=True)
        self.replace('{"app_id":"1",' + json.dumps(self.migrated(tenant, record))[1:])
        self.request(tenant, "core", refused=True)
        self.request(tenant, "ads-daily", refused=True)

    def test_private_file_and_socket_required(self):
        tenant = "orgalpha"
        self.replace(self.migrated(tenant, self.legacy(tenant)))
        pipe = subprocess.run([sys.executable, "-ISB", SCRIPT, tenant, "core"],
                              cwd=self.folder, capture_output=True, env=self.environment(tenant), timeout=5)
        self.assertEqual((pipe.returncode, pipe.stdout, pipe.stderr), (1, b"", b""))
        self.source.chmod(0o644)
        self.request(tenant, "core", refused=True)
        self.source.chmod(0o600)
        moved = self.source.rename(self.folder / "original")
        self.source.symlink_to(moved)
        self.request(tenant, "core", refused=True)
        self.source.unlink()
        self.request(tenant, "core", refused=True)


if __name__ == "__main__":
    unittest.main()
