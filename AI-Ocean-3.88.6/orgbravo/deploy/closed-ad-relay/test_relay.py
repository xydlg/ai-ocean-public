"""Offline tests for the SSH protocol and the scoped official adapter."""

from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import relay


ACCOUNT = "90071992547409931"
APP = "90071992547409943"
SOURCE = {"project": 90071992547410003, "promotion": 90071992547410004}
NEW = {"project": 90071992547410103, "promotion": 90071992547410104}
NOW = 1_800_000_000_000
SECRET = "synthetic-fixture-token"


class RelayFixture(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "config.json"
        self.state = Path(directory.name) / "state"
        self.state.mkdir(mode=0o700)
        self.config = {
            "version": 1, "company": "orgbravo", "accountId": ACCOUNT, "edition": "marketing", "appId": APP,
            "mode": "execute", "allowCleanup": True,
            "sourceProjectId": str(SOURCE["project"]), "sourcePromotionId": str(SOURCE["promotion"]),
            "authorization": {"verifiedAt": relay.iso_utc(NOW - 60_000), "expiresAt": relay.iso_utc(NOW + 60_000),
                              "evidence": "offline-grant",
                              "permissions": relay.READ_PERMISSIONS + relay.CREATE_PERMISSIONS + relay.DELETE_PERMISSIONS},
            "projectBody": {"advertiser_id": int(ACCOUNT), "operation": "DISABLE",
                            "delivery_setting": {"budget": Decimal("39.01")}},
            "promotionBody": {"advertiser_id": int(ACCOUNT), "operation": "DISABLE", "project_id": "{{project_id}}",
                              "promotion_materials": {"video_material_list": [{"video_id": "fixture-original"}]}},
        }
        self.save()
        self.rows = {layer: {SOURCE[layer]: self.row(layer, SOURCE[layer], SOURCE["project"])} for layer in relay.LAYERS}
        self.calls = []
        self.expires = NOW + 180_000
        self.app_info = {"code": 0, "request_id": "fixture-app-check",
                         "data": {"app_id": int(APP), "token_api_list": sorted(relay.APP_CLOSED_PAIR) +
                                  ["/local/project/create/"], "display_name": "private test marker"}}

    def save(self):
        self.path.write_text(relay.exact_json(self.config), encoding="utf-8")
        self.path.chmod(0o600)

    def row(self, layer, object_id, parent=None):
        row = {"advertiser_id": int(ACCOUNT), f"{layer}_id": object_id,
               "opt_status": "DISABLE", "status_first": "FIXTURE_ACTIVE"}
        if layer == "promotion":
            row["project_id"] = parent
        return row

    def upstream(self, method, path, token, *, query=None, body=None):
        self.assertEqual(token, SECRET)
        if path == relay.APP_INFO_PATH:
            self.assertEqual((method, query, body), ("GET", None, None))
            self.calls.append((method, "app", "info", None))
            return json.dumps(self.app_info)
        layer, operation = relay.ROUTES[(method, path)]
        arguments = json.loads(query["filtering"] if query else body)
        self.calls.append((method, layer, operation, arguments))
        if method == "GET":
            rows = [row for key, row in self.rows[layer].items()
                    if key in arguments.get("ids", [key]) and
                    ("project_id" not in arguments or row.get("project_id") == arguments["project_id"]) and
                    (arguments.get("status_first") != "PROMOTION_STATUS_NOT_DELETE" or
                     row["status_first"] != "PROMOTION_STATUS_DELETED")]
            data = {"list": rows, "page_info": {"page": 1, "page_size": int(query["page_size"]),
                                                "total_number": len(rows), "total_page": int(bool(rows))}}
        elif operation == "create":
            object_id = NEW[layer]
            self.rows[layer][object_id] = self.row(layer, object_id, arguments.get("project_id"))
            data = {f"{layer}_id": object_id}
        else:
            ids = arguments[f"{layer}_ids"]
            self.rows[layer][ids[0]]["status_first"] = relay.DELETED_STATUS[layer][0]
            data = {f"{layer}_ids": ids}
        return json.dumps({"code": 0, "request_id": f"{layer}.{operation}", "data": data})

    def handle(self, message, send=None):
        return relay.handle(message, self.path, self.state, send=send or self.upstream,
                            broker=self.broker, now=lambda: NOW)

    def broker(self, company, app, _now):
        self.assertEqual((company, app), (self.config["company"], self.config["appId"]))
        return SECRET, self.expires

    def get(self, layer, filtering, **changes):
        query = relay.list_query(layer, ACCOUNT, filtering)
        return self.handle({"action": "request", "method": "GET", "path": relay.route(layer, "list"),
                            "query": {**query, **changes}})

    def post(self, layer, operation, body, send=None, **extra):
        return self.handle({"action": "request", "method": "POST", "path": relay.route(layer, operation),
                            "body": relay.exact_json(body), **extra}, send)

    def create(self, layer, send=None, *, request_key=None, **changes):
        body = dict(self.config[f"{layer}Body"])
        if layer == "promotion":
            body["project_id"] = NEW["project"]
        key = {} if request_key is None else {"requestKey": request_key}
        return self.post(layer, "create", {**body, **changes}, send, **key)

    def delete(self, layer, object_id=None):
        return self.post(layer, "delete", {"advertiser_id": int(ACCOUNT),
                         f"{layer}_ids": [object_id if object_id is not None else NEW[layer]]})

    def posts(self):
        return [call[1:3] for call in self.calls if call[0] == "POST"]


class RelayTests(RelayFixture):
    def test_read_only_live_grant_uses_two_exact_scoped_gets_and_no_state(self):
        for key in ("mode", "authorization", "projectBody", "promotionBody"):
            self.config.pop(key)
        self.config["company"] = "orgalpha"
        self.expires = NOW + 6_000
        self.save()
        status = self.handle({"action": "status"})["capability"]
        self.assertEqual((status["company"], status["mode"], status["code"], status["appId"], status["appIdSuffix"]),
                         ("orgalpha", "read", "read_verified", APP, APP[-4:]))
        self.assertEqual(status["permissions"], relay.READ_PERMISSIONS)
        self.assertEqual(status["appApiCoverage"], "closed_pair")
        self.assertEqual(status["evidence"], "project.list · promotion.list")
        self.assertEqual(relay.timestamp(status["expiresAt"]), self.expires)
        self.assertEqual(self.calls, [
            ("GET", "project", "list", {**relay.PROJECT_ALL, "ids": [SOURCE["project"]]}),
            ("GET", "promotion", "list", {**relay.PROMOTION_ALL, "ids": [SOURCE["promotion"]],
                                          "project_id": SOURCE["project"]}),
            ("GET", "app", "info", None),
        ])
        self.assertNotIn(SECRET, json.dumps(status))
        self.assertNotIn("private test marker", json.dumps(status))
        self.assertNotIn("token_api_list", status)
        self.assertNotIn("fixture-app-check", json.dumps(status))
        self.assertEqual(list(self.state.iterdir()), [])
        with self.assertRaisesRegex(relay.RelayError, "authorization_unverified"):
            self.post("project", "create", {"advertiser_id": int(ACCOUNT), "operation": "DISABLE"})
        self.assertEqual(self.posts(), [])

    def test_app_coverage_requires_same_app_and_exact_top_level_routes(self):
        self.config["mode"] = "read"
        self.config.pop("authorization")
        self.save()
        original = self.app_info.copy()
        paths = original["data"]["token_api_list"]
        variations = [
            {"code": 1},
            {"data": {"app_id": int(APP) + 1, "token_api_list": paths}},
            {"data": {"app_id": int(APP), "token_api_list": [item for item in paths if item != "/project/create/"]}},
            {"data": {"app_id": int(APP), "token_api_list": paths + [{"path": "/project/create/"}]}},
            {"data": {"app_id": int(APP), "token_api_list": ",".join(paths)}},
        ]
        for change in variations:
            with self.subTest(change=change):
                self.calls.clear()
                self.app_info = {**original, **change}
                status = self.handle({"action": "status"})["capability"]
                self.assertEqual((status["mode"], status["permissions"], status["code"]),
                                 ("read", relay.READ_PERMISSIONS, "read_verified"))
                self.assertNotIn("appApiCoverage", status)
                self.assertEqual([call[1] for call in self.calls], ["project", "promotion", "app"])

        def unavailable(method, path, token, **options):
            if path == relay.APP_INFO_PATH:
                raise relay.RelayError("upstream_unavailable")
            return self.upstream(method, path, token, **options)

        status = self.handle({"action": "status"}, unavailable)["capability"]
        self.assertEqual((status["mode"], status["code"]), ("read", "read_verified"))
        self.assertNotIn("appApiCoverage", status)
        with self.assertRaisesRegex(relay.RelayError, "denied_route"):
            self.handle({"action": "request", "method": "GET", "path": relay.APP_INFO_PATH, "query": {}})

    def test_read_only_rejects_sample_other_object_parent_fields_and_account(self):
        self.config["mode"] = "read"
        self.save()
        source = {**relay.PROJECT_ALL, "ids": [SOURCE["project"]]}
        raw = self.get("project", source)["envelopeText"]
        self.assertIn(str(SOURCE["project"]), raw)
        for layer, filtering, changes, code in [
            ("project", {}, {}, "denied_scope"),
            ("project", {**source, "ids": [NEW["project"]]}, {}, "denied_scope"),
            ("promotion", {**relay.PROMOTION_ALL, "ids": [SOURCE["promotion"]], "project_id": NEW["project"]},
             {}, "denied_scope"),
            ("project", source, {"advertiser_id": str(int(ACCOUNT) + 1)}, "wrong_account"),
            ("project", source, {"fields": '["access_token"]'}, "invalid_request"),
            ("project", source, {"page": "2"}, "invalid_request"),
        ]:
            with self.subTest(layer=layer, code=code), self.assertRaisesRegex(relay.RelayError, code):
                self.get(layer, filtering, **changes)
        self.assertEqual(len(self.calls), 1)

    def test_live_read_status_requires_two_valid_rows_and_receipts(self):
        self.config["mode"] = "read"
        self.config.pop("authorization")
        self.save()
        self.rows["promotion"][SOURCE["promotion"]]["project_id"] = NEW["project"]
        status = self.handle({"action": "status"})["capability"]
        self.assertEqual((status["mode"], status["permissions"], status["evidence"]), ("read", [], None))
        self.assertEqual(len(self.calls), 2)
        self.rows["promotion"][SOURCE["promotion"]]["project_id"] = SOURCE["project"]

        def no_audit(method, path, token, **options):
            value = json.loads(self.upstream(method, path, token, **options))
            value.pop("request_id")
            return json.dumps(value)

        status = self.handle({"action": "status"}, no_audit)["capability"]
        self.assertEqual((status["code"], status["permissions"]), ("read_unverified", []))
        self.assertEqual(self.posts(), [])

    def test_writes_require_unexpired_grant_create_authorization_and_both_payloads(self):
        original = self.config["authorization"]
        for change, code in [
            ({"authorization": {**original, "expiresAt": relay.iso_utc(NOW)}}, "authorization_unverified"),
            ({"authorization": {**original, "permissions": relay.READ_PERMISSIONS}}, "create_unverified"),
            ({"mode": "read"}, "policy_denied"),
        ]:
            with self.subTest(code=code):
                before = self.config.copy()
                self.config.update(change)
                self.save()
                result = self.handle({"action": "status"})["capability"]
                self.assertEqual((result["mode"], result["code"]), ("read", code))
                with self.assertRaisesRegex(relay.RelayError, code):
                    self.create("project")
                self.config = before
        self.config.pop("projectBody")
        self.config.pop("promotionBody")
        self.save()
        with self.assertRaisesRegex(relay.RelayError, "template_unverified"):
            self.post("project", "create", {"advertiser_id": int(ACCOUNT), "operation": "DISABLE"})
        self.assertEqual(self.posts(), [])
        self.assertEqual(list(self.state.iterdir()), [])

    def test_production_creation_needs_no_deletion_rights(self):
        self.config["allowCleanup"] = False
        self.config["authorization"]["permissions"] = relay.READ_PERMISSIONS + relay.CREATE_PERMISSIONS
        self.save()
        capability = self.handle({"action": "status"})["capability"]
        self.assertEqual((capability["mode"], capability["permissions"]),
                         ("execute", relay.READ_PERMISSIONS + relay.CREATE_PERMISSIONS))
        self.create("project")
        with self.assertRaisesRegex(relay.RelayError, "cleanup_unverified"):
            self.delete("project")
        self.assertEqual(self.posts(), [("project", "create")])

    def test_template_preflight_compares_both_fixed_payloads_without_writing(self):
        req = {"action": "template_check", "company": "orgbravo", "accountId": ACCOUNT, "edition": "marketing",
               **{key: relay.exact_json(self.config[key]) for key in ("projectBody", "promotionBody")}}
        self.assertTrue(self.handle(req)["matches"])
        req["promotionBody"] = relay.exact_json({**self.config["promotionBody"], "name": "changed"})
        self.assertFalse(self.handle(req)["matches"])
        self.assertEqual(self.calls, [])

    def test_fixed_paths_and_exact_payload_and_linked_parent(self):
        with self.assertRaisesRegex(relay.RelayError, "parent_unverified"):
            self.create("promotion")
        with self.assertRaisesRegex(relay.RelayError, "payload_mismatch"):
            self.create("project", operation="ENABLE")
        with self.assertRaisesRegex(relay.RelayError, "payload_mismatch"):
            self.create("project", delivery_setting={"budget": Decimal("39.0100001")})
        with self.assertRaisesRegex(relay.RelayError, "wrong_account"):
            self.create("project", advertiser_id=int(ACCOUNT) + 1)
        for path in ("/open_api/v3.0/project/update/", "/open_api/v3.0/project/operate/",
                     "https://another.invalid" + relay.route("project", "create")):
            with self.assertRaisesRegex(relay.RelayError, "denied_route"):
                self.handle({"action": "request", "method": "POST", "path": path, "body": "{}"})
        raw = self.create("project")["envelopeText"]
        self.assertIn(str(NEW["project"]), raw)
        with self.assertRaisesRegex(relay.RelayError, "parent_unverified"):
            self.create("promotion", project_id=SOURCE["project"])
        self.rows["project"][NEW["project"]]["opt_status"] = "ENABLE"
        with self.assertRaisesRegex(relay.RelayError, "parent_unverified"):
            self.create("promotion")
        self.rows["project"][NEW["project"]]["opt_status"] = "DISABLE"
        self.create("promotion")
        with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
            self.create("promotion")
        self.assertEqual(self.posts(), [("project", "create"), ("promotion", "create")])

    def test_unknown_claim_blocks_two_connections_and_survives_reopening(self):
        started, release = Event(), Event()

        def lost(*args, **options):
            self.upstream(*args, **options)
            started.set()
            if not release.wait(5):
                self.fail("fixture did not release response")
            raise relay.RelayError("upstream_unavailable")

        with ThreadPoolExecutor(max_workers=1) as executor:
            first = executor.submit(self.create, "project", lost)
            try:
                self.assertTrue(started.wait(5))
                with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
                    self.create("project")
            finally:
                release.set()
            with self.assertRaisesRegex(relay.RelayError, "upstream_unavailable"):
                first.result(timeout=6)
        with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
            self.create("project")
        with self.assertRaisesRegex(relay.RelayError, "parent_unverified"):
            self.create("promotion")
        with self.assertRaisesRegex(relay.RelayError, "target_unverified"):
            self.delete("project")
        self.assertEqual(self.posts(), [("project", "create")])

    def test_recovery_only_own_closed_layers_and_child_first_with_empty_parent(self):
        self.create("project")
        self.create("promotion")
        with self.assertRaisesRegex(relay.RelayError, "target_unverified"):
            self.delete("promotion", SOURCE["promotion"])
        with self.assertRaisesRegex(relay.RelayError, "children_present"):
            self.delete("project")
        self.rows["promotion"][NEW["promotion"]]["opt_status"] = "ENABLE"
        with self.assertRaisesRegex(relay.RelayError, "target_unverified"):
            self.delete("promotion")
        self.rows["promotion"][NEW["promotion"]]["opt_status"] = "DISABLE"
        self.delete("promotion")
        with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
            self.delete("promotion")
        extra = NEW["promotion"] + 1
        self.rows["promotion"][extra] = self.row("promotion", extra, NEW["project"])
        with self.assertRaisesRegex(relay.RelayError, "children_present"):
            self.delete("project")
        del self.rows["promotion"][extra]
        self.delete("project")
        self.assertEqual(self.posts(), [("project", "create"), ("promotion", "create"),
                                        ("promotion", "delete"), ("project", "delete")])
        path = self.state / "relay.sqlite3"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        with sqlite3.connect(path) as state:
            proof = list(state.execute("SELECT layer,create_receipt,delete_receipt FROM dispatch ORDER BY layer"))
        self.assertEqual(proof, [("project", "project.create", "project.delete"),
                                 ("promotion", "promotion.create", "promotion.delete")])

    def test_owner_and_token_leak_are_rejected(self):
        query = relay.list_query("project", ACCOUNT, {**relay.PROJECT_ALL, "ids": [SOURCE["project"]]})
        message = {"action": "request", "method": "GET", "path": relay.route("project", "list"), "query": query}

        def wrong_account(method, path, token, **options):
            value = json.loads(self.upstream(method, path, token, **options))
            value["data"]["list"][0]["advertiser_id"] += 1
            return json.dumps(value)

        with self.assertRaisesRegex(relay.RelayError, "upstream_scope_mismatch"):
            self.handle(message, wrong_account)
        with self.assertRaisesRegex(relay.RelayError, "upstream_unavailable"):
            self.handle(message, lambda *args, **options: json.dumps({"code": 1, "message": "\u0000" + SECRET}))

    def test_private_configuration_and_state_reject_surprising_types(self):
        self.path.chmod(0o644)
        with self.assertRaisesRegex(relay.RelayError, "invalid_config"):
            self.handle({"action": "status"})
        self.path.chmod(0o600)
        actual_fstat = relay.os.fstat

        def installed_mode(fd):
            info = actual_fstat(fd)
            return SimpleNamespace(st_mode=(info.st_mode & ~0o777) | 0o640, st_gid=relay.os.getgid(),
                                   st_uid=0, st_nlink=1)

        with patch.object(relay.os, "fstat", side_effect=installed_mode):
            self.assertEqual(self.handle({"action": "status"})["capability"]["mode"], "execute")
        actual = self.path.with_name("actual.json")
        self.path.rename(actual)
        self.path.symlink_to(actual)
        with self.assertRaisesRegex(relay.RelayError, "invalid_config"):
            self.handle({"action": "status"})
        self.path.unlink()
        actual.rename(self.path)
        self.state.chmod(0o755)
        with self.assertRaisesRegex(relay.RelayError, "state_unavailable"):
            self.create("project")
        self.assertEqual(self.posts(), [])

    def test_broker_path_app_and_expiry_are_fixed_and_https_never_follows_redirect(self):
        with patch.object(relay.socket, "socket") as factory:
            connection = factory.return_value.__enter__.return_value
            stream = connection.makefile.return_value.__enter__.return_value
            for company in ("orgbravo", "orgalpha"):
                stream.read.return_value = json.dumps({"access_token": SECRET,
                                                       "access_token_expires_at": NOW + 1, "app_id": int(APP)}).encode()
                self.assertEqual(relay.read_broker(company, APP, lambda: NOW), (SECRET, NOW + 1))
                connection.connect.assert_called_with(relay.TOKEN_SOCKETS[company])
            with self.assertRaisesRegex(relay.RelayError, "credential_unavailable"):
                relay.read_broker("orgalpha", APP, lambda: NOW + 1)
            with self.assertRaisesRegex(relay.RelayError, "credential_scope_mismatch"):
                relay.read_broker("orgbravo", "42", lambda: NOW)
        with patch.object(relay.ssl, "create_default_context"), patch.object(relay.http.client, "HTTPSConnection") as factory:
            connection = factory.return_value
            connection.getresponse.return_value.status = 302
            connection.getresponse.return_value.getheader.return_value = None
            with self.assertRaisesRegex(relay.RelayError, "upstream_unavailable"):
                relay.api_request("GET", relay.route("project", "list"), SECRET)
            factory.assert_called_once()
            self.assertEqual(factory.call_args.args, (relay.API_HOST, 443))
            connection.request.assert_called_once()

    def test_one_message_and_unique_json_keys(self):
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            relay.parse_line(b'{"action":"status"}\n{"action":"status"}\n', 100, "invalid_request")
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            relay.parse_line(b'{"action":"status","action":"request"}\n', 100, "invalid_request")
        self.assertEqual(relay.parse_line(b'{"action":"status"}\n', 100, "invalid_request"), {"action": "status"})

    def test_cli_emits_one_error_envelope_before_touching_broker_or_state(self):
        process = subprocess.run([sys.executable, "-ISB", relay.__file__, str(self.path), str(self.state)],
                                 input=b'{"action":"request","method":"POST","path":"/update","body":"{}"}\n',
                                 capture_output=True, timeout=5, check=True)
        self.assertEqual(process.stderr, b"")
        self.assertEqual(process.stdout.splitlines(), [b'{"ok":false,"code":"denied_route"}'])
        self.assertEqual(list(self.state.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
