from contextlib import closing
from copy import deepcopy
import json

import relay
from test_relay import ACCOUNT, NEW, SOURCE, RelayFixture


class CreateReceiptTests(RelayFixture):
    keys = {"project": "a" * 64, "promotion": "b" * 64}

    def test_separate_autonomous_pairs_preserve_parent_keys_and_unchanged_source_payloads(self):
        pairs = ["auto-create-" + char * 64 for char in ("1", "2")]
        def key(pair, layer):
            return relay.sha256(relay.exact_json([pair, layer, "create", 1]).encode("ascii")).hexdigest()

        def publish(pair, layer, parent=None):
            body = dict(self.config[layer + "Body"])
            if layer == "promotion":
                body["project_id"] = parent
            return self.post(layer, "create", body, send=send, requestKey=key(pair, layer), autonomousRequest=pair)

        def send(method, path, token, **options):
            if method != "POST":
                return self.upstream(method, path, token, **options)
            layer, action = relay.ROUTES[(method, path)]
            args = json.loads(options["body"])
            self.calls.append((method, layer, action, args))
            obj = NEW[layer] + len(self.calls) * 100
            self.rows[layer][obj] = self.row(layer, obj, args.get("project_id"))
            return json.dumps({"code": 0, "request_id": str(obj), "data": {layer + "_id": obj}})

        parents = []
        for pair in pairs:
            parent = json.loads(publish(pair, "project")["envelopeText"])["data"]["project_id"]
            if parents:
                with self.assertRaisesRegex(relay.RelayError, "parent_unverified"):
                    publish(pair, "promotion", parents[0])
            parents.append(parent)
            child = json.loads(publish(pair, "promotion", parent)["envelopeText"])["data"]["promotion_id"]
            with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
                publish(pair, "project")
            self.assertEqual(self.query("promotion", parentId=str(parent), requestKey=key(pair, "promotion"))["id"], str(child))
        self.assertNotEqual(*parents)
        self.assertEqual(len(self.posts()), 4)

    def submit(self, layer, send=None):
        return self.create(layer, send, request_key=self.keys[layer])

    def query(self, layer, **override):
        message = {"action": "create_receipt", "company": self.config["company"], "accountId": ACCOUNT,
                   "edition": "marketing", "layer": layer, "requestKey": self.keys[layer],
                   "parentId": str(NEW["project"]) if layer == "promotion" else None, **override}
        return self.handle(message, lambda *a, **kw: self.fail("receipt lookup contacted the platform"))["receipt"]

    def read_new(self, layer, recovered_id):
        filters = {**(relay.PROJECT_ALL if layer == "project" else relay.PROMOTION_ALL), "ids": [int(recovered_id)]}
        if layer == "promotion":
            filters["project_id"] = NEW["project"]
        [row] = json.loads(self.get(layer, filters)["envelopeText"])["data"]["list"]
        self.assertEqual(str(row[layer + "_id"]), recovered_id)
        return row

    def test_recorded_responses_survive_client_disconnect_and_readonly_downgrade(self):
        self.assertTrue(self.handle({"action": "status"})["capability"]["createReceiptByKey"])
        for layer in relay.LAYERS:
            self.submit(layer)  # Discard the entire SSH response. The next call has a new DB connection.
            with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
                self.submit(layer)
        posts = [call for call in self.calls if call[0] == "POST"]
        self.assertEqual([call[1] for call in posts], list(relay.LAYERS))
        for *_, body in posts:
            self.assertEqual(body["operation"], "DISABLE")
            self.assertNotIn("requestKey", body)
        self.config["mode"] = "read"
        self.save()
        for layer in relay.LAYERS:
            receipt = self.query(layer)
            self.assertEqual((receipt["source"], receipt["status"], receipt["requestKey"], receipt["id"],
                              receipt["platformRequestId"]), ("request_receipt", "created", self.keys[layer],
                                                              str(NEW[layer]), layer + ".create"))
        self.assertNotIn("id", self.query("project", requestKey=self.keys["promotion"]))
        self.assertNotIn("id", self.query("promotion", parentId=str(SOURCE["project"])))
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            self.query("project", accountId="42")
        self.config["authorization"]["permissions"] = []
        self.save()
        with self.assertRaisesRegex(relay.RelayError, "read_unverified"):
            self.query("project")

    def test_missing_or_lost_upstream_receipt_is_unknown_and_never_reposted(self):
        self.assertEqual(self.query("project")["status"], "unknown")
        self.assertEqual(list(self.state.iterdir()), [])

        def lost(*args, **kwargs):
            self.upstream(*args, **kwargs)
            raise relay.RelayError("upstream_unavailable")

        with self.assertRaisesRegex(relay.RelayError, "upstream_unavailable"):
            self.submit("project", lost)
        self.assertNotIn("id", self.query("project"))
        with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
            self.submit("project")
        self.assertEqual(self.posts(), [("project", "create")])

    def test_cleanup_uses_recovered_ids_and_preserves_existing_objects(self):
        originals = deepcopy(self.rows)
        recovered = {}
        for layer in relay.LAYERS:
            self.submit(layer)
            recovered[layer] = self.query(layer)["id"]
            self.assertEqual(self.read_new(layer, recovered[layer])["opt_status"], "DISABLE")
        with self.assertRaisesRegex(relay.RelayError, "target_unverified"):
            self.delete("promotion", SOURCE["promotion"])
        for layer in ("promotion", "project"):
            if layer == "project":
                self.rows["promotion"][125] = self.row("promotion", 125, NEW["project"])
                with self.assertRaisesRegex(relay.RelayError, "children_present"):
                    self.delete(layer, int(recovered[layer]))
                del self.rows["promotion"][125]
            self.assertTrue(self.delete(layer, int(recovered[layer]))["ok"])
            self.assertEqual(self.read_new(layer, recovered[layer])["status_first"], relay.DELETED_STATUS[layer][0])
        self.assertEqual(self.posts(), [("project", "create"), ("promotion", "create"),
                                        ("promotion", "delete"), ("project", "delete")])
        for layer in relay.LAYERS:
            active = {key: row for key, row in self.rows[layer].items() if row["status_first"] != relay.DELETED_STATUS[layer][0]}
            self.assertEqual(active, originals[layer])

    def test_historical_unkeyed_receipt_cannot_be_reassigned(self):
        self.create("project")
        with closing(relay.open_state(self.state, self.config)) as db, db:
            db.execute("DROP INDEX dispatch_create_key")
            db.execute("ALTER TABLE dispatch DROP COLUMN request_key")
        self.assertEqual(self.query("project")["status"], "unknown")
        self.submit("promotion")
        self.assertNotIn("id", self.query("project"))
        self.assertEqual(self.query("promotion")["id"], str(NEW["promotion"]))
        self.config["appId"] = "43"
        self.save()
        with self.assertRaisesRegex(relay.RelayError, "state_scope_mismatch"):
            self.query("promotion")

    def test_single_pair_schema_migrates_without_reissuing_an_existing_request(self):
        self.submit("project")
        with closing(relay.open_state(self.state, self.config)) as db, db:
            db.execute("ALTER TABLE dispatch RENAME TO multi")
            db.execute("""CREATE TABLE dispatch(layer TEXT PRIMARY KEY, created_at INTEGER, object_id TEXT UNIQUE,
                        create_receipt TEXT, deleted_at INTEGER, delete_ack INTEGER DEFAULT 0,
                        delete_receipt TEXT, request_key TEXT)""")
            columns = "layer,created_at,object_id,create_receipt,deleted_at,delete_ack,delete_receipt,request_key"
            db.execute(f"INSERT INTO dispatch({columns}) SELECT {columns} FROM multi")
            db.execute("DROP TABLE multi")
        self.assertEqual(self.query("project")["id"], str(NEW["project"]))
        self.submit("promotion")
        self.assertEqual(self.query("promotion")["id"], str(NEW["promotion"]))
        with self.assertRaisesRegex(relay.RelayError, "already_claimed"):
            self.submit("project")
        self.assertEqual(len(self.posts()), 2)

    def test_request_keys_are_limited_to_create(self):
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            self.create("project", request_key="bad")
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            self.query("project", requestKey="bad")
        with self.assertRaisesRegex(relay.RelayError, "invalid_request"):
            self.post("project", "delete", {}, requestKey=self.keys["project"])
        self.assertEqual(self.posts(), [])
