import hashlib
import io
import json
import multiprocessing
import os
import stat
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from threading import Event
from unittest.mock import Mock, call, patch

import refresh


APP_ID = "101"
SECRET = "unit-test-secret"
NOW_MS = 1_800_000_000_000
HOUR_MS = 3_600_000
CRASH_AFTER_FIRST_GRANT = 72


def rotated(_secret, old_token):
    return {
        "access_token": "new-access-" + old_token,
        "refresh_token": "new-refresh-" + old_token,
        "expires_in": 86_400,
        "refresh_token_expires_in": 2_592_000,
    }


def read_grant(path):
    return json.loads(path.read_bytes())


def crash_after_first_grant_write(directory, old_token):
    exchange = Mock(side_effect=rotated)
    replace_json = refresh.replace_json

    def write_then_crash(path, value):
        replace_json(path, value)
        if path.parent == directory:
            exchange.assert_called_once_with(SECRET, old_token)
            os._exit(CRASH_AFTER_FIRST_GRANT)

    with patch.object(refresh, "replace_json", write_then_crash):
        refresh.run(directory, SECRET, exchange=exchange, clock=lambda: NOW_MS)


class RefreshTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"OE_APP_ID": APP_ID})
        env.start()
        self.addCleanup(env.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.directory.chmod(0o700)
        self.exchange = Mock(side_effect=rotated)

    def grant(self, label, *, access_left=24 * HOUR_MS, refresh_left=30 * 24 * HOUR_MS,
              **overrides):
        record = {
            "app_id": APP_ID,
            "source": "platform_callback",
            "received_at": "2030-01-02T10:00:00.000Z",
            "access_token": "access-" + label,
            "refresh_token": "refresh-" + label,
            "access_token_expires_at": NOW_MS + access_left,
            "refresh_token_expires_at": NOW_MS + refresh_left,
            "advertiser_ids": [str(2**53 + 1)],
            **overrides,
        }
        name = hashlib.sha256(label.encode()).hexdigest() + ".json"
        path = self.directory / name
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(record, file)
        return path

    def invoke(self, force=None):
        return refresh.run(self.directory, SECRET, force, exchange=self.exchange,
                           clock=lambda: NOW_MS)

    def assert_rotated(self, path, before, issued_at=NOW_MS):
        after = read_grant(path)
        reply = rotated(SECRET, before["refresh_token"])
        for key in ("access_token", "refresh_token"):
            self.assertEqual(after[key], reply[key])
        self.assertEqual(after["access_token_expires_at"], issued_at + reply["expires_in"] * 1000)
        self.assertEqual(after["refresh_token_expires_at"],
                         issued_at + reply["refresh_token_expires_in"] * 1000)
        for key in ("app_id", "source", "received_at", "advertiser_ids"):
            self.assertEqual(after[key], before[key])
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_refresh_windows_include_the_boundary_on_either_token(self):
        healthy = self.grant("healthy", access_left=6 * HOUR_MS + 1,
                             refresh_left=48 * HOUR_MS + 1)
        healthy_before = read_grant(healthy)
        due = [
            self.grant("access-boundary", access_left=6 * HOUR_MS),
            self.grant("refresh-boundary", refresh_left=48 * HOUR_MS),
            self.grant("expired-access", access_left=-1),
        ]
        previous = [(path, read_grant(path)) for path in due]

        self.assertEqual(self.invoke(), 0)
        self.assertCountEqual(self.exchange.call_args_list,
                              [call(SECRET, record["refresh_token"]) for _, record in previous])
        for path, record in previous:
            self.assert_rotated(path, record)
        self.assertEqual(read_grant(healthy), healthy_before)

    def test_expired_refresh_token_is_never_sent_even_when_forced(self):
        path = self.grant("expired-refresh", access_left=-HOUR_MS, refresh_left=-1)
        self.invoke()
        self.invoke(force=path.name)
        self.exchange.assert_not_called()

    def test_success_with_same_pair_and_remaining_ttl_does_not_claim_a_renewal(self):
        path = self.grant("unchanged", access_left=5 * HOUR_MS + 564)
        before = read_grant(path)
        self.exchange.side_effect = None
        self.exchange.return_value = {
            "access_token": before["access_token"], "refresh_token": before["refresh_token"],
            "expires_in": 5 * 3600, "refresh_token_expires_in": 30 * 86400,
        }
        self.assertEqual(self.invoke(), 0)
        record = read_grant(path)
        self.assertEqual(record["last_refresh_result"], "unchanged")
        self.assertIn("refresh_checked_at", record)
        self.assertNotIn("refreshed_at", record)
        for field in ("access_token_expires_at", "refresh_token_expires_at"):
            self.assertEqual(record[field], before[field])
        self.exchange.reset_mock()
        for elapsed in (15 * 60_000, HOUR_MS - 1):
            refresh.run(self.directory, SECRET, exchange=self.exchange, clock=lambda: NOW_MS + elapsed)
            self.exchange.assert_not_called()
        self.exchange.side_effect = rotated
        refresh.run(self.directory, SECRET, exchange=self.exchange, clock=lambda: NOW_MS + HOUR_MS)
        self.exchange.assert_called_once()
        self.assert_rotated(path, before, NOW_MS + HOUR_MS)

    def test_real_deadline_extension_with_unchanged_strings_is_recorded(self):
        path = self.grant("extension", access_left=HOUR_MS)
        before = read_grant(path)
        self.exchange.side_effect = None
        self.exchange.return_value = {
            "access_token": before["access_token"], "refresh_token": before["refresh_token"],
            "expires_in": 86400, "refresh_token_expires_in": 30 * 86400,
        }
        self.assertEqual(self.invoke(), 0)
        record = read_grant(path)
        self.assertEqual(record["last_refresh_result"], "extended")
        self.assertEqual(record["refresh_checked_at"], record["refreshed_at"])
        self.assertEqual(record["access_token_expires_at"], NOW_MS + 24 * HOUR_MS)

    def test_force_targets_the_full_filename_of_one_healthy_grant(self):
        first = self.grant("first")
        second = self.grant("second")
        before_first, before_second = read_grant(first), read_grant(second)

        self.assertEqual(self.invoke(force=second.name), 0)
        self.exchange.assert_called_once_with(SECRET, before_second["refresh_token"])
        self.assertEqual(read_grant(first), before_first)
        self.assert_rotated(second, before_second)

    def test_deferred_due_grants_are_picked_up_on_the_next_run(self):
        paths = [self.grant(str(i), access_left=0) for i in range(refresh.REQUEST_LIMIT + 1)]
        self.assertEqual(self.invoke(), 0)
        self.assertEqual(self.exchange.call_count, refresh.REQUEST_LIMIT)
        self.assertEqual(self.invoke(), 0)
        self.assertEqual(self.exchange.call_count, len(paths))
        self.assertTrue(all(read_grant(path)["last_refresh_result"] == "renewed" for path in paths))

    def test_shared_token_is_rotated_once_for_all_copies_with_their_own_metadata(self):
        first = self.grant("due-copy", access_left=0, refresh_token="fixture-shared")
        second = self.grant("healthy-copy", refresh_token="fixture-shared",
                            source="browser_state_verified", advertiser_ids=[str(2**53 + 3)],
                            received_at="2030-01-01T09:00:00.000Z")
        previous = [(path, read_grant(path)) for path in (first, second)]

        (self.directory / ".renewal").mkdir(mode=0o700)
        with patch.object(refresh, "sync_dir", wraps=refresh.sync_dir) as sync:
            self.assertEqual(self.invoke(), 0)
            self.assertEqual(sync.call_args_list.count(call(self.directory)), 1)
        for path, record in previous:
            self.assert_rotated(path, record)
        self.assertEqual(self.invoke(), 0)
        self.exchange.assert_called_once_with(SECRET, "fixture-shared")

    def test_foreign_app_grants_remain_isolated_even_if_a_token_value_matches(self):
        own = self.grant("owned", access_left=0, refresh_token="fixture-shared")
        foreign = self.grant("other-app", access_left=0, app_id="202",
                             refresh_token="fixture-shared")
        foreign_only = self.grant("other-app-only", access_left=0, app_id="202")
        own_before = read_grant(own)
        foreign_before = [(path, read_grant(path)) for path in (foreign, foreign_only)]

        self.invoke()
        self.exchange.assert_called_once_with(SECRET, "fixture-shared")
        self.assert_rotated(own, own_before)
        for path, record in foreign_before:
            self.assertEqual(read_grant(path), record)

    def check_no_automatic_resubmission(self, error):
        path = self.grant("blocked", access_left=0)
        old_token = read_grant(path)["refresh_token"]
        self.exchange.side_effect = error
        self.assertNotEqual(self.invoke(), 0)
        self.exchange.assert_called_once_with(SECRET, old_token)

        self.exchange.reset_mock()
        self.exchange.side_effect = rotated
        self.invoke()
        self.exchange.assert_not_called()

    def test_40107_is_not_resubmitted_in_the_next_scheduled_run(self):
        self.check_no_automatic_resubmission(refresh.ProviderError(40107))

    def test_uncertain_exchange_is_not_resubmitted_in_the_next_scheduled_run(self):
        self.check_no_automatic_resubmission(refresh.Uncertain())

    def test_crash_between_grant_writes_recovers_without_another_exchange(self):
        old = "shared-before-crash"
        first = self.grant("first-copy", access_left=0, refresh_token=old)
        second = self.grant("second-copy", refresh_token=old, source="browser_state_verified")
        previous = [(path, read_grant(path)) for path in (first, second)]
        worker = multiprocessing.get_context("spawn").Process(
            target=crash_after_first_grant_write, args=(self.directory, old))
        worker.start()
        try:
            worker.join(timeout=10)
            self.assertEqual(worker.exitcode, CRASH_AFTER_FIRST_GRANT)
        finally:
            if worker.is_alive():
                worker.kill()
                worker.join(timeout=5)
            worker.close()

        new = rotated(SECRET, old)
        self.assertCountEqual([read_grant(path)["refresh_token"] for path, _ in previous],
                              [old, new["refresh_token"]])
        journals = list((self.directory / ".renewal").glob("*.json"))
        self.assertEqual(len(journals), 1)
        ready = read_grant(journals[0])
        self.assertEqual(ready["state"], "ready")
        for key in ("access_token", "refresh_token"):
            self.assertEqual(ready["fields"][key], new[key])

        self.assertEqual(self.invoke(), 0)
        self.exchange.assert_not_called()
        for path, record in previous:
            self.assert_rotated(path, record)

    def test_overlapping_workers_send_only_one_request(self):
        path = self.grant("concurrent", access_left=0)
        before = read_grant(path)
        in_exchange, release = Event(), Event()

        def wait_for_other_worker(secret, token):
            in_exchange.set()
            if not release.wait(timeout=10):
                raise AssertionError("timed out waiting for the concurrent worker")
            return rotated(secret, token)

        self.exchange.side_effect = wait_for_other_worker
        with ThreadPoolExecutor(max_workers=2) as workers:
            first = workers.submit(self.invoke)
            try:
                self.assertTrue(in_exchange.wait(timeout=5))
                overlapping = workers.submit(self.invoke)
                self.assertEqual(overlapping.result(timeout=5), 0)
                self.exchange.assert_called_once_with(SECRET, before["refresh_token"])
            finally:
                release.set()
            self.assertEqual(first.result(timeout=5), 0)
        self.exchange.assert_called_once_with(SECRET, before["refresh_token"])
        self.assert_rotated(path, before)

    def test_bad_journal_only_blocks_its_own_grant(self):
        path = self.grant("damaged", access_left=0)
        before = read_grant(path)
        journal_dir = self.directory / ".renewal"
        journal_dir.mkdir(mode=0o700)
        journal = journal_dir / (refresh.fingerprint(before["refresh_token"]) + ".json")
        healthy = self.grant("healthy")
        for record in (b"{", b'{"state":"retry","after":"tomorrow","attempt":1}',
                       b'{"state":"ready","members":[],"fields":{}}'):
            with self.subTest(journal=record):
                journal.write_bytes(record)
                journal.chmod(0o600)
                old = read_grant(healthy)
                self.exchange.reset_mock()
                self.assertNotEqual(self.invoke(), 0)
                self.exchange.assert_not_called()
                self.assertNotEqual(self.invoke(force=healthy.name), 0)
                self.exchange.assert_called_once_with(SECRET, old["refresh_token"])
                self.assert_rotated(healthy, old)
                self.assertEqual(read_grant(path), before)
                self.assertEqual(journal.read_bytes(), record)

    def test_expired_alias_does_not_supply_expiry_to_a_valid_alias(self):
        # The expired alias sorts first and has different access metadata.
        paths = [self.grant(name, access_left=0, refresh_token="shared") for name in ("a", "b")]
        expired, valid = sorted(paths)
        record = read_grant(expired)
        record["refresh_token_expires_at"] = NOW_MS - 1
        refresh.write_json(expired, record)
        original = read_grant(valid)
        self.exchange.side_effect = None
        self.exchange.return_value = {"access_token": original["access_token"], "refresh_token": "shared"}
        self.assertEqual(self.invoke(), 0)
        self.exchange.assert_called_once_with(SECRET, "shared")
        for path in paths:
            saved = read_grant(path)
            self.assertEqual(saved["refresh_token_expires_at"], original["refresh_token_expires_at"])

    def test_one_write_failure_preserves_the_result_and_other_groups_can_rotate(self):
        damaged = self.grant("cannot-publish", access_left=-HOUR_MS)
        healthy = self.grant("publishable", access_left=0)
        older, before = read_grant(damaged), read_grant(healthy)
        original_write = refresh.replace_json

        def write(path, value):
            if path == damaged:
                raise OSError("synthetic disk error")
            original_write(path, value)

        with patch.object(refresh, "replace_json", write):
            self.assertNotEqual(self.invoke(), 0)
            self.assert_rotated(healthy, before)
            self.assertEqual(read_grant(damaged), older)
            self.assertEqual(self.exchange.call_count, 2)
        self.exchange.reset_mock()
        self.assertEqual(self.invoke(), 0)
        self.assert_rotated(damaged, older)
        self.exchange.assert_not_called()

    def test_unwritable_first_alias_does_not_hold_back_healthy_siblings(self):
        paths = sorted(self.grant(label, access_left=0, refresh_token="shared")
                       for label in ("a", "b", "c"))
        before = [read_grant(path) for path in paths]
        replace = refresh.replace_json

        def fail_first(path, value):
            if path == paths[0]:
                raise OSError("synthetic storage error")
            replace(path, value)

        with patch.object(refresh, "replace_json", fail_first):
            self.assertEqual(self.invoke(), 1)
            self.assertEqual(read_grant(paths[0]), before[0])
            for path, record in zip(paths[1:], before[1:]):
                self.assert_rotated(path, record)
            self.assertEqual(self.invoke(), 1)
            self.exchange.assert_called_once_with(SECRET, "shared")

        with patch.object(refresh, "sync_dir", wraps=refresh.sync_dir) as sync:
            self.assertEqual(self.invoke(), 0)
            self.assertEqual(sync.call_args_list.count(call(self.directory)), 1)
        self.assert_rotated(paths[0], before[0])
        self.exchange.assert_called_once_with(SECRET, "shared")

    def test_directory_sync_retried_before_recovery_evidence_is_removed(self):
        path = self.grant("sync", access_left=0)
        old = read_grant(path)
        journals = self.directory / ".renewal"
        journals.mkdir(mode=0o700)
        journal = journals / (refresh.fingerprint(old["refresh_token"]) + ".json")
        sync = refresh.sync_dir

        def fail_grant_directory(directory):
            if directory == self.directory:
                raise OSError("synthetic directory sync error")
            sync(directory)

        with patch.object(refresh, "sync_dir", fail_grant_directory):
            self.assertEqual(self.invoke(), 1)
            self.assert_rotated(path, old)
            self.assertEqual(self.invoke(), 1)
            self.assertEqual(read_grant(journal)["state"], "ready")
        self.assertEqual(self.invoke(), 0)
        self.assertFalse(journal.exists())
        self.exchange.assert_called_once_with(SECRET, old["refresh_token"])

    def test_grant_expiring_while_the_worker_runs_is_skipped(self):
        path = self.grant("expires-during-check", access_left=0, refresh_left=1)
        before = read_grant(path)
        clock = Mock(side_effect=[NOW_MS, NOW_MS + 1])
        self.assertNotEqual(refresh.run(self.directory, SECRET, exchange=self.exchange, clock=clock), 0)
        self.exchange.assert_not_called()
        self.assertEqual(read_grant(path), before)

    def test_oversized_update_leaves_the_previous_file_intact(self):
        path = self.grant("too-large")
        before = path.read_bytes()
        with self.assertRaisesRegex(ValueError, "oversized"):
            refresh.write_json(path, {"name": "字" * (refresh.SIZE_LIMIT // 3 + 1)})
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(list(self.directory.glob("*.tmp")), [])

    def test_deployment_profile_pins_identity_and_directory(self):
        with patch.dict(os.environ, {"OE_APP_SECRET": SECRET, "STATE_DIRECTORY": str(self.directory)}):
            profile = dict(expected_app_id=APP_ID, expected_directory=str(self.directory), log_prefix="fixture")
            self.assertEqual(refresh.main([], **profile), 0)
            with patch.dict(os.environ, {"OE_APP_ID": "999"}):
                self.assertEqual(refresh.main([], **profile), "fixture invalid_configuration")
            with patch.dict(os.environ, {"STATE_DIRECTORY": str(self.directory.parent)}):
                self.assertEqual(refresh.main([], **profile), "fixture invalid_configuration")

    def test_platform_rate_limits_back_off_then_succeed_without_logging_credentials(self):
        path = self.grant("throttled", access_left=0)
        before = read_grant(path)
        new = rotated(SECRET, before["refresh_token"])
        logs = io.StringIO()

        def reply(status, payload):
            response = Mock(status=status)
            response.read.return_value = json.dumps(payload).encode()
            return response

        minute = 60_000
        schedule = [
            (NOW_MS, 1, False),
            (NOW_MS + 15 * minute - 1, 1, False),
            (NOW_MS + 15 * minute, 2, False),
            (NOW_MS + 45 * minute - 1, 2, False),
            (NOW_MS + 45 * minute, 3, True),
        ]
        with patch.object(refresh.http.client, "HTTPSConnection") as https:
            connection = https.return_value
            connection.getresponse.side_effect = [
                reply(200, {"code": 40100, "message": "throttled " + SECRET}),
                reply(429, {}),
                reply(200, {"code": 0, "data": new}),
            ]
            with redirect_stdout(logs), redirect_stderr(logs):
                for now, requests, success in schedule:
                    with self.subTest(time=now):
                        result = refresh.run(self.directory, SECRET, exchange=refresh.call_provider,
                                             clock=lambda: now)
                        self.assertEqual(result == 0, success)
                        self.assertEqual(connection.request.call_count, requests)
                        if not success:
                            self.assertEqual(read_grant(path), before)

        self.assert_rotated(path, before, issued_at=schedule[-1][0])
        output = logs.getvalue()
        self.assertTrue(output.strip())
        for value in (SECRET, before["access_token"], before["refresh_token"],
                      new["access_token"], new["refresh_token"]):
            self.assertNotIn(value, output)


if __name__ == "__main__":
    unittest.main()
