"""Isolated fixtures for the live room and authorized account socket reader."""

from collections import deque
from configparser import ConfigParser
from datetime import datetime, timezone
from pathlib import Path
import json
import socket
import ssl
import struct
import time
import unittest
from unittest.mock import MagicMock, Mock, patch
from urllib.parse import parse_qs, urlsplit

import provider


COMPANY = "orgbravo"
ACCOUNT = "9007199254740993"
ANCHOR = "9007199254740995"
ROOM = "7710000000000000001"
TOKEN = "synthetic-access-token-only"
NOW = int(datetime(2026, 12, 8, 16, 20, tzinfo=timezone.utc).timestamp()) * 1000
QUERY_END = "2026-12-09 23:59:59"


def listed(rows, *, page=1, total=None, **extra):
    size = provider.PAGE_SIZE
    total = len(rows) if total is None else total
    return {"list": rows, "page_info": {"page": page, "page_size": size, "total_number": total,
            "total_page": (total + size - 1) // size}, **extra}


def authorization(handle, auth_type="ACCOUNT", **extra):
    return {"aweme_id": handle, "auth_type": auth_type, "auth_status": "AUTHRIZED",
            "open_id": "private-directory-id", "aweme_name": "Private nickname", **extra}


def room(**extra):
    return {"room_id": int(ROOM), "anchor_id": int(ANCHOR), "room_status": "LIVING",
            "room_create_time": "2026-12-08 23:41:11", "room_finish_time": QUERY_END,
            "anchor_nick": "Private nickname 01234", "room_qrcode": "https://example.test/private", **extra}


class FixtureApi:
    def __init__(self, replies):
        self.replies = deque(replies)
        self.calls = []
        self.closed = False

    def get(self, path, parameters):
        self.calls.append((path, parameters))
        result = self.replies.popleft()
        if isinstance(result, BaseException):
            raise result
        return result

    def close(self):
        self.closed = True


class CaptureTests(unittest.TestCase):
    def capture(self, replies, *, now=lambda: NOW, grants=(TOKEN, TOKEN)):
        api = FixtureApi(replies)
        self.api = api
        self.grant = Mock(side_effect=grants)
        factory = Mock(return_value=api)
        result = provider.capture(COMPANY, ACCOUNT, now=now, read_projected_grant=self.grant, api_factory=factory)
        if api.calls:
            factory.assert_called_once_with(TOKEN)
            self.assertTrue(api.closed)
        return result

    def assert_unknown(self, result, observed_at=NOW):
        self.assertEqual(result, {"version": 1, "company": COMPANY, "accountId": ACCOUNT, "observedAt": observed_at,
                                  "status": "unknown", "identities": [], "rooms": []})

    def test_authorized_handles_exact_queries_cross_midnight_and_duplicate_rooms(self):
        finished_id = str(int(ROOM) + 1)
        result = self.capture([
            listed([authorization("Example_2"), authorization("01234"), authorization("01234", "VIDEO_ITEM")]),
            listed([room(), room(fields={"live_watch_count": 12}),
                    room(room_id=finished_id, room_status="END",
                         room_create_time="2026-12-08 20:00:00", room_finish_time="2026-12-08 22:30:00")]),
            listed([]),
        ])
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["identities"], [{"handle": "01234", "anchorId": ANCHOR},
                                               {"handle": "Example_2", "anchorId": None}])
        self.assertEqual(result["rooms"], [
            {"handle": "01234", "anchorId": ANCHOR, "roomId": finished_id, "state": "END",
             "startedAt": NOW - (4 * 60 + 20) * 60_000, "endedAt": NOW - 110 * 60_000},
            {"handle": "01234", "anchorId": ANCHOR, "roomId": ROOM, "state": "LIVING",
             "startedAt": NOW - (38 * 60 + 49) * 1000, "endedAt": None},
        ])
        queries = self.api.calls
        self.assertEqual([path for path, _ in queries], [provider.AUTH_PATH, provider.ROOM_PATH, provider.ROOM_PATH])
        self.assertTrue(all(query["advertiser_id"] == ACCOUNT for _, query in queries))
        self.assertEqual([json.loads(query["filtering"]) for _, query in queries],
                         [{"auth_status": ["AUTHRIZED"]}, {"aweme_ids": ["01234"]}, {"aweme_ids": ["Example_2"]}])
        for _, query in queries[1:]:
            self.assertEqual((query["start_time"], query["end_time"]), ("2026-12-07 00:00:00", QUERY_END))
        self.assertEqual(self.grant.call_count, 2)
        raw = json.dumps(result)
        for omitted in ("Private nickname", "private-directory-id", "qrcode", "live_watch_count", TOKEN):
            self.assertNotIn(omitted, raw)

    def test_end_requires_actual_platform_time(self):
        for state, reported_end in (("END", QUERY_END), ("END", ""), ("END", None),
                                    ("PAUSE", "2026-12-09 00:15:00"), ("PREPARING", QUERY_END)):
            with self.subTest(state=state, reported_end=reported_end):
                result = self.capture([listed([authorization("exact-1")]),
                                       listed([room(room_status=state, room_finish_time=reported_end)])])
                self.assertEqual(result["rooms"][0]["state"], state)
                self.assertIsNone(result["rooms"][0]["endedAt"])

    def test_empty_directory_requires_explicit_complete_page(self):
        for page_count in (0, 1):
            empty = listed([])
            empty["page_info"]["total_page"] = page_count
            with self.subTest(complete=page_count):
                result = self.capture([empty])
                self.assertEqual((result["status"], result["identities"], result["rooms"]), ("ok", [], []))
                self.assertEqual(len(self.api.calls), 1)
        for page in ({}, {"list": []}, dict(listed([]), list=None), listed([], total=1)):
            with self.subTest(incomplete=page):
                self.assert_unknown(self.capture([page]))

    def test_empty_room_page_can_omit_total_but_must_confirm_zero_pages_and_rows(self):
        auth = listed([authorization("a")])
        empty = listed([])
        del empty["page_info"]["total_number"]
        result = self.capture([auth, empty])
        self.assertEqual((result["status"], result["identities"], result["rooms"]),
                         ("ok", [{"handle": "a", "anchorId": None}], []))
        for incomplete in ({"page_info": empty["page_info"]}, dict(empty, list=None),
                           dict(empty, page_info=dict(empty["page_info"], total_page=1)),
                           dict(empty, page_info=dict(empty["page_info"], page_size=0))):
            with self.subTest(incomplete=incomplete):
                self.assert_unknown(self.capture([auth, incomplete]))
        self.assert_unknown(self.capture([empty]))

    def test_room_report_can_prove_complete_pagination_without_total_rows(self):
        with patch.object(provider, "PAGE_SIZE", 2):
            auth = listed([authorization("a")])
            head = listed([room(), room(room_id=int(ROOM) + 1)], total=3)
            last = listed([room(room_id=int(ROOM) + 2)], page=2, total=3)
            del head["page_info"]["total_number"]
            del last["page_info"]["total_number"]
            result = self.capture([auth, head, last])
            self.assertEqual(result["status"], "ok")
            self.assertEqual(len(result["rooms"]), 3)
            self.assertEqual([query["page"] for _, query in self.api.calls], [1, 1, 2])
            for invalid in ([dict(head, list=head["list"][:1])], [head, dict(last, list=[])],
                            [head, dict(last, page_info=dict(last["page_info"], total_page=3))],
                            [head, dict(last, page_info=dict(last["page_info"], total_number=3))]):
                with self.subTest(invalid=invalid):
                    self.assert_unknown(self.capture([auth, *invalid]))

    def test_pagination_reads_each_page_and_rejects_inconsistent_or_repeated_pages(self):
        with patch.object(provider, "PAGE_SIZE", 2):
            a, b = authorization("a"), authorization("b")
            start = listed([a, b], total=3)
            later = listed([authorization("a", "VIDEO_ITEM")], page=2, total=3)
            result = self.capture([start, later, listed([]), listed([])])
            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["identities"], [{"handle": "a", "anchorId": None}, {"handle": "b", "anchorId": None}])
            self.assertEqual([query["page"] for _, query in self.api.calls], [1, 2, 1, 1])
            possible_partials = [
                [start, listed([], page=2, total=3)],
                [start, listed([a], page=2, total=2)],
                [start, listed([a], page=1, total=3)],
                [listed([a, b], total=4), listed([b, a], page=2, total=4)],
                [start, TimeoutError("upstream timeout")],
                [start, dict(later, page_info={"page": True, "page_size": 2, "total_number": 3, "total_page": 2})],
            ]
            for partial in possible_partials:
                with self.subTest(partial=partial):
                    self.assert_unknown(self.capture(partial))
            first = listed([authorization("a")])
            early_rooms = listed([room(), room(room_id=int(ROOM) + 1)], total=3)
            self.assert_unknown(self.capture([first, early_rooms, TimeoutError("room page unavailable")]))

    def test_upstream_identity_conflicts_and_cross_account_rows_are_unknown(self):
        ambiguous = [
            [listed([authorization("a", advertiser_id="9007199254740994")])],
            [listed([authorization("a")], advertiser_id="9007199254740994")],
            [listed([authorization("a")]), listed([room(advertiser_id="9007199254740994")])],
            [listed([authorization("a")]), listed([room(), room(anchor_id=int(ANCHOR) + 1)])],
            [listed([authorization("a"), authorization("b")]), listed([room()]), listed([room()])],
            [listed([authorization("a"), authorization("b")]), listed([room()]),
             listed([room(anchor_id=int(ANCHOR) + 1)])],
            [listed([authorization("a")]), listed([room(), room(room_status="PAUSE")])],
        ]
        for replies in ambiguous:
            with self.subTest(replies=replies):
                self.assert_unknown(self.capture(replies))

    def test_invalid_handles_and_times_cannot_become_empty_success(self):
        for value in ("", "abc\n", "a\u200bb", "a\u00a0b", "a\ud800b", " a", 123, "a" * 129):
            with self.subTest(handle=value):
                self.assert_unknown(self.capture([listed([authorization(value)])]))
        denied = authorization("a")
        denied["auth_status"] = "REVOKED"
        self.assert_unknown(self.capture([listed([denied])]))
        for row in (room(room_id=True), room(anchor_id=1.0), room(room_create_time="2026-12-09 00:21:00"),
                    room(room_status="END", room_finish_time="2026-12-08 23:15:00"),
                    room(room_status="END", room_finish_time="2026-12-08 23:41:11"),
                    room(room_status="END", room_finish_time="yesterday"),
                    room(room_create_time=None), room(room_status="UNKNOWN")):
            with self.subTest(room=row):
                self.assert_unknown(self.capture([listed([authorization("a")]), listed([row])]))

    def test_unicode_handles_and_query_punctuation_are_preserved(self):
        handle = "直播😀#&id=9"
        result = self.capture([listed([authorization(handle)]), listed([])])
        self.assertEqual(result["identities"], [{"handle": handle, "anchorId": None}])
        self.assertEqual(json.loads(self.api.calls[1][1]["filtering"]), {"aweme_ids": [handle]})

    def test_provider_limits_fail_before_exposing_partial_data(self):
        with patch.object(provider, "MAX_HANDLES", 1):
            self.assert_unknown(self.capture([listed([authorization("a"), authorization("b")])]))
            self.assertEqual(len(self.api.calls), 1)
        with patch.object(provider, "MAX_ROOMS", 1):
            self.assert_unknown(self.capture([listed([authorization("a")]),
                                             listed([room(), room(room_id=int(ROOM) + 1)])]))
        with patch.object(provider, "MAX_PAGES", 1):
            self.assert_unknown(self.capture([listed([authorization("a")] * provider.PAGE_SIZE,
                                                     total=provider.PAGE_SIZE + 1)]))
            self.assertEqual(len(self.api.calls), 1)

    def test_grant_rotation_and_local_midnight_discard_in_progress_results(self):
        replies = [listed([authorization("a")]), listed([room()])]
        self.assert_unknown(self.capture(replies, grants=(TOKEN, "synthetic-rotated-token")))
        self.assert_unknown(self.capture(replies, grants=(TOKEN, provider.Unavailable())))
        readings = iter([NOW - 20 * 60_000 - 1])
        self.assert_unknown(self.capture(replies, now=lambda: next(readings, NOW)))

    def test_absolute_deadline_after_partial_capture(self):
        api = FixtureApi([listed([authorization("a"), authorization("b")]), listed([room()])])
        normal_get = api.get

        def slow_last_query(path, parameters):
            if len(api.calls) == 2:
                time.sleep(5)
                self.fail("The capture allowed a slow request to overrun its deadline")
            return normal_get(path, parameters)

        api.get = slow_last_query
        with patch.object(provider, "CAPTURE_TIMEOUT", 0.1):
            result = provider.capture(COMPANY, ACCOUNT, now=lambda: NOW,
                                      read_projected_grant=lambda *_: TOKEN, api_factory=lambda _: api)
        self.assert_unknown(result)
        self.assertTrue(api.closed)

    def test_token_echo_as_an_identity_cannot_escape(self):
        self.assert_unknown(self.capture([listed([authorization(TOKEN)])]))
        self.assertEqual(len(self.api.calls), 1)


class DirectoryTests(unittest.TestCase):
    def capture(self, replies, *, grants=(TOKEN, TOKEN)):
        self.api = FixtureApi(replies)
        self.grant = Mock(side_effect=grants)
        factory = Mock(return_value=self.api)
        result = provider.capture_directory(COMPANY, ACCOUNT, now=lambda: NOW,
                                            read_projected_grant=self.grant, api_factory=factory)
        factory.assert_called_once_with(grants[0])
        self.assertTrue(self.api.closed)
        return result

    def assert_unknown(self, result):
        self.assertEqual(result, {"version": 1, "company": COMPANY, "accountId": ACCOUNT, "observedAt": NOW,
                                  "status": "unknown", "identities": []})

    def test_directory_reads_authorizations_only_with_conservative_nicknames(self):
        with patch.object(provider, "PAGE_SIZE", 4):
            first = [
                authorization("01234", aweme_name="\u00a0小主播 😀  "),
                authorization("a_b", "VIDEO_ITEM", aweme_name="Old name"),
                authorization("missing", "LIVE_ROOM", aweme_name=None, nickname="Unverified"),
                authorization("直播#&id=9", "FUTURE_AUTHORIZATION", aweme_name="\u200bhidden"),
            ]
            second = [
                authorization("01234", "VIDEO_ITEM", aweme_name="小主播 😀"),
                authorization("a_b", aweme_name="New name"),
                authorization("no-name", aweme_name="\u00a0 "),
                authorization("number", aweme_name=42),
            ]
            third = [
                authorization("truncated", aweme_name="😀" * 129),
                authorization("missing", "VIDEO_ITEM", aweme_name=None),
                authorization("long", aweme_name="😀" * 128),
                authorization("absent"),
            ]
            del third[-1]["aweme_name"]
            result = self.capture([listed(rows, page=page, total=12, advertiser_id=int(ACCOUNT))
                                   for page, rows in enumerate((first, second, third), 1)])
        self.assertEqual(result, {
            "version": 1, "company": COMPANY, "accountId": ACCOUNT, "observedAt": NOW, "status": "ok",
            "identities": [{"handle": "01234", "nickname": "小主播 😀"},
                           {"handle": "a_b", "nickname": None}, {"handle": "absent", "nickname": None},
                           {"handle": "long", "nickname": "😀" * 128}, {"handle": "missing", "nickname": None},
                           {"handle": "no-name", "nickname": None}, {"handle": "number", "nickname": None},
                           {"handle": "truncated", "nickname": None}, {"handle": "直播#&id=9", "nickname": None}],
        })
        self.assertEqual(self.api.calls, [
            (provider.AUTH_PATH, {"advertiser_id": ACCOUNT, "filtering": '{"auth_status":["AUTHRIZED"]}',
                                  "page": page, "page_size": 4}) for page in range(1, 4)])
        self.assertEqual(self.grant.call_count, 2)

    def test_directory_reads_more_than_the_live_limits(self):
        total = provider.MAX_CALLS * provider.PAGE_SIZE
        rows = [authorization(f"handle_{index:04d}", aweme_name="直" * 128) for index in range(total)]
        result = self.capture([listed(rows[start:start + provider.PAGE_SIZE], total=total, page=page)
                               for page, start in enumerate(range(0, total, provider.PAGE_SIZE), 1)])
        self.assertEqual(result["status"], "ok")
        self.assertEqual(len(result["identities"]), total)
        self.assertEqual(len(self.api.calls), provider.MAX_CALLS)
        self.assertTrue(all(path == provider.AUTH_PATH for path, _ in self.api.calls))
        self.assertGreater(len(provider.encode(result, ensure_ascii=False)), provider.MAX_REPLY_BYTES)
        self.assert_unknown(self.capture([listed(rows[:provider.PAGE_SIZE], total=total + 1)]))
        with patch.object(provider, "MAX_DIRECTORY_REPLY_BYTES", 256):
            self.assert_unknown(self.capture([listed(rows[:1])]))

    def test_directory_failures_never_look_like_empty_authorizations(self):
        result = self.capture([listed([])])
        self.assertEqual((result["status"], result["identities"]), ("ok", []))
        revoked = authorization("a")
        revoked["auth_status"] = "REVOKED"
        first = listed([authorization(str(index)) for index in range(provider.PAGE_SIZE)],
                       total=provider.PAGE_SIZE + 1)
        failures = ([listed([revoked])], [listed([authorization("a b")])],
                    [listed([authorization("a", advertiser_id="9")])],
                    [listed([authorization("a")], advertiser_id="9")],
                    [first, TimeoutError()], [first, listed([], page=2, total=provider.PAGE_SIZE + 1)])
        for replies in failures:
            with self.subTest(replies=replies):
                self.assert_unknown(self.capture(replies))
        self.assert_unknown(self.capture([listed([authorization("a")])], grants=(TOKEN, "rotated-grant")))

    def test_token_echo_cannot_escape_in_either_display_field(self):
        token = TOKEN + '"\\'
        for row in (authorization(token), authorization("a", aweme_name=f"Here {token}")):
            with self.subTest(row=row):
                self.assert_unknown(self.capture([listed([row])], grants=(token, token)))


class TransportTests(unittest.TestCase):
    def test_company_projection_is_read_only_and_bound_to_the_actual_app(self):
        for company, app in provider.APP_IDS.items():
            grant = {"app_id": int(app), "access_token": TOKEN, "access_token_expires_at": NOW + 1000}
            connection = MagicMock()
            connection.__enter__.return_value = connection
            connection.recv.side_effect = [json.dumps(grant).encode(), b""]
            with self.subTest(company=company), patch.object(provider.socket, "socket", return_value=connection):
                self.assertEqual(provider.read_grant(company, lambda: NOW), TOKEN)
                connection.connect.assert_called_once_with(f"/run/oe-delivery-{company}.sock")
                connection.send.assert_not_called()
                connection.sendall.assert_not_called()
                for invalid in (dict(grant, app_id="999"), dict(grant, access_token_expires_at=NOW),
                                dict(grant, refresh_token="synthetic-secret"), dict(grant, access_token="bad\nheader")):
                    connection.recv.side_effect = [json.dumps(invalid).encode(), b""]
                    with self.assertRaises(provider.Unavailable):
                        provider.read_grant(company, lambda: NOW)
                connection.recv.side_effect = [b"x" * (provider.MAX_GRANT_BYTES + 1)]
                with self.assertRaises(provider.Unavailable):
                    provider.read_grant(company, lambda: NOW)

    def test_https_uses_verified_fixed_host_get_and_rejects_redirect_http_and_api_errors(self):
        reply = {"code": 0, "data": listed([])}
        with (patch.object(provider.ssl.SSLContext, "load_verify_locations", autospec=True) as ca,
              patch.object(provider.http.client, "HTTPSConnection", autospec=True) as connect):
            api = provider.OfficialApi(TOKEN)
            tls = connect.call_args.kwargs["context"]
            self.assertEqual(connect.call_args.args, ("api.oceanengine.com", 443))
            self.assertTrue(tls.check_hostname)
            self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
            self.assertEqual(ca.call_args.kwargs, {"cafile": provider.CA_FILE})
            connection = connect.return_value
            response = connection.getresponse.return_value
            response.__enter__.return_value = response
            response.getheader.side_effect = {"Location": "https://example.test/no-redirect"}.get
            parameters = {"advertiser_id": ACCOUNT, "filtering": '{"aweme_ids":["直播#&id=9"]}'}
            for status, payload in ((302, reply), (429, reply), (200, dict(reply, code=40100))):
                response.status = status
                response.read.return_value = json.dumps(payload).encode()
                with self.subTest(status=status, payload=payload), self.assertRaises(provider.Unavailable):
                    api.get(provider.AUTH_PATH, parameters)
            self.assertEqual(connection.request.call_count, 3)
            response.status = 200
            response.read.return_value = json.dumps(reply).encode()
            self.assertEqual(api.get(provider.AUTH_PATH, parameters), reply["data"])
            method, target = connection.request.call_args.args
            self.assertEqual((method, urlsplit(target).path), ("GET", provider.AUTH_PATH))
            self.assertEqual(parse_qs(urlsplit(target).query), {key: [value] for key, value in parameters.items()})
            self.assertEqual(connection.request.call_args.kwargs["headers"]["Access-Token"], TOKEN)
            with self.assertRaises(provider.Unavailable):
                api.get("/open_api/v3.0/project/create/", {})
            with patch.object(provider, "MAX_CALLS", 4), self.assertRaises(provider.Unavailable):
                api.get(provider.AUTH_PATH, parameters)
            self.assertEqual(connection.request.call_count, 4)

    def test_socket_only_accepts_the_intended_linux_peer(self):
        peer = Mock(family=socket.AF_UNIX)
        peer.getsockname.return_value = provider.LIVE_SOCKETS[COMPANY]
        with patch.object(provider.socket, "SO_PEERCRED", 17, create=True):
            peer.getsockopt.return_value = struct.pack("3i", 123, 9001, 9001)
            provider.verify_peer(peer, COMPANY, 9001)
            with self.assertRaises(provider.Unavailable):
                provider.verify_peer(peer, "orgalpha", 9001)
            with self.assertRaises(provider.Unavailable):
                provider.verify_peer(peer, COMPANY, 9002)
            peer.getsockopt.return_value = struct.pack("3i", 123, 0, 0)
            with self.assertRaises(provider.Unavailable):
                provider.verify_peer(peer, COMPANY, 9001)

    def test_standalone_socket_one_message_and_malformed_request_paths(self):
        requests = [
            b'{"accountId":9007199254740993}\n', b'{"accountId":"9007199254740993","company":"orgalpha"}\n',
            b'{"accountId":"9","account\\u0049d":"8"}\n', b'{"accountId":"9"}\n{"accountId":"8"}\n',
            b'{"accountId":" 9"}\n', b'{"accountId":"9%2F"}\n', b'{"accountId":"9"}',
            b'{"accountId":["9"]}\n', b'{"accountId":"09"}\n', b'{"accountId":"9"}\n' + b" " * 256,
            b'{"accountId":"9","operation":"rooms"}\n', b'{"accountId":"9","operation":null}\n',
            b'{"accountId":9,"operation":"aweme-directory"}\n',
            b'{"accountId":"9","operation":"aweme-directory","company":"orgalpha"}\n',
            b'{"accountId":"9","operation":"aweme-directory","operation":"aweme-directory"}\n',
        ]
        response = provider.snapshot(COMPANY, ACCOUNT, NOW)
        reader = Mock(return_value=response)
        with patch.object(provider, "verify_peer", autospec=True):
            for request in requests + [json.dumps({"accountId": ACCOUNT}).encode() + b"\n"]:
                caller, reader_connection = socket.socketpair()
                with caller, reader_connection:
                    caller.sendall(request)
                    caller.shutdown(socket.SHUT_WR)
                    provider.serve_once(reader_connection, COMPANY, 9001, read_snapshot=reader)
                    reader_connection.shutdown(socket.SHUT_WR)
                    message = bytearray()
                    while True:
                        chunk = caller.recv(4096)
                        if not chunk:
                            break
                        message.extend(chunk)
                if request in requests:
                    self.assertEqual(message, b"")
                    reader.assert_not_called()
                else:
                    self.assertEqual(message.count(b"\n"), 1)
                    self.assertEqual(json.loads(message), response)
                    reader.assert_called_once_with(COMPANY, ACCOUNT)
        reader.reset_mock()
        caller, reader_connection = socket.socketpair()
        with caller, reader_connection, patch.object(provider, "verify_peer", side_effect=provider.Unavailable):
            caller.sendall(json.dumps({"accountId": ACCOUNT}).encode() + b"\n")
            provider.serve_once(reader_connection, COMPANY, 9001, read_snapshot=reader)
            reader.assert_not_called()

    def test_standalone_socket_dispatches_directory_without_changing_live_request(self):
        snapshot = Mock()
        response = provider.directory(COMPANY, ACCOUNT, NOW, status="ok",
                                      identities=[{"handle": "live_host", "nickname": "直播主播"}])
        directory = Mock(return_value=response)
        caller, reader_connection = socket.socketpair()
        with caller, reader_connection, patch.object(provider, "verify_peer", autospec=True) as peer:
            caller.sendall(json.dumps({"operation": "aweme-directory", "accountId": ACCOUNT}).encode() + b"\n")
            caller.shutdown(socket.SHUT_WR)
            provider.serve_once(reader_connection, COMPANY, 9001, read_snapshot=snapshot, read_directory=directory)
            reader_connection.shutdown(socket.SHUT_WR)
            with caller.makefile("rb") as stream:
                message = stream.read()
        self.assertEqual(message, provider.encode(response, ensure_ascii=False) + b"\n")
        peer.assert_called_once_with(reader_connection, COMPANY, 9001)
        directory.assert_called_once_with(COMPANY, ACCOUNT)
        snapshot.assert_not_called()

    def test_units_do_not_share_company_users_or_delivery_sockets(self):
        directory = Path(__file__).resolve().parent
        for company, other in (("orgbravo", "orgalpha"), ("orgalpha", "orgbravo")):
            with self.subTest(company=company):
                name = f"ai-ocean-live-room-{company}"
                socket_unit = ConfigParser(interpolation=None)
                self.assertTrue(socket_unit.read(directory / (name + ".socket")))
                self.assertEqual(socket_unit["Socket"]["ListenStream"], f"/run/{name}.sock")
                self.assertEqual(socket_unit["Socket"]["SocketUser"], provider.COLLECTOR_USER)
                self.assertEqual(socket_unit["Socket"]["SocketMode"], "0600")
                self.assertEqual(socket_unit["Socket"]["Accept"], "yes")
                service_unit = ConfigParser(interpolation=None)
                self.assertTrue(service_unit.read(directory / (name + "@.service")))
                self.assertIn(f"oe-delivery-{company}.socket", service_unit["Unit"]["After"].split())
                service = service_unit["Service"]
                self.assertEqual(service["User"], f"oe-q-{company}")
                self.assertTrue(service["ExecStart"].endswith(f"/deploy/live-room-reader/provider.py {company}"))
                self.assertEqual(service["StandardInput"], "socket")
                self.assertEqual(service["StandardError"], "null")
                self.assertIn(f"-/run/oe-delivery-{other}.sock", service["InaccessiblePaths"].split())
                self.assertNotIn("LoadCredential", service)


if __name__ == "__main__":
    unittest.main()
