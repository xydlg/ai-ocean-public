"""Offline fixtures for the collector's account-scoped today operation."""

import json
import socket
import unittest
from unittest.mock import Mock, patch

import provider
from test_provider import ACCOUNT, ANCHOR, COMPANY, NOW, QUERY_END, ROOM, TOKEN, FixtureApi, authorization, listed, room


class TodayCaptureTests(unittest.TestCase):
    def capture(self, replies, *, now=lambda: NOW, grants=(TOKEN, TOKEN)):
        self.api = FixtureApi(replies)
        self.grants = Mock(side_effect=grants)
        result = provider.capture_today(COMPANY, ACCOUNT, now=now,
                                        read_projected_grant=self.grants, api_factory=lambda _: self.api)
        self.assertTrue(self.api.closed)
        self.assertTrue(all(query["advertiser_id"] == ACCOUNT for _, query in self.api.calls))
        return result

    def assert_unknown(self, result, **extras):
        self.assertEqual(result, {"snapshot": provider.snapshot(COMPANY, ACCOUNT, NOW), "names": [], **extras})

    def test_today_intervals_display_names_exact_handle_and_numeric_room(self):
        midnight = provider.parse_time("2026-12-09 00:00:00")
        new_anchor = str(int(ANCHOR) + 1)
        ended_id = str(int(ROOM) + 1)
        unknown_end_id = str(int(ROOM) + 2)
        report = listed([
            room(anchor_nick="  主播甲 (ID:00123)  ", advertiser_id=int(ACCOUNT)),
            room(room_id=ended_id, anchor_id=int(new_anchor), room_status="END",
                 room_finish_time="2026-12-09 00:16:00", anchor_nick="官方数字主播（ID：未入当前授权目录）"),
            room(room_id=unknown_end_id, room_status="END", room_finish_time="-", anchor_nick="主播甲"),
            room(room_id="old-invalid-id", room_status="END", room_finish_time="2026-12-09 00:00:00"),
            room(room_id="old-invalid-id", room_status="END", room_finish_time="2026-12-08 23:46:00"),
            room(room_id="old-invalid-id", room_status="PREPARING"),
        ])
        del report["page_info"]["total_number"]
        with patch.object(provider, "MAX_ROOMS", 3):
            result = self.capture([listed([authorization("00123"), authorization("unused")]), report])
        snapshot = result["snapshot"]
        self.assertEqual((snapshot["status"], snapshot["observedAt"]), ("ok", NOW))
        self.assertEqual(snapshot["identities"], [{"handle": "00123", "anchorId": ANCHOR},
                                                  {"handle": "unused", "anchorId": None}])
        self.assertEqual([(row["roomId"], row["anchorId"], row["state"], row["handle"], row["endedAt"])
                          for row in snapshot["rooms"]], [
            (ROOM, ANCHOR, "LIVING", "00123", None),
            (ended_id, new_anchor, "END", None, midnight + 16 * 60_000),
            (unknown_end_id, ANCHOR, "END", None, None),
        ])
        self.assertEqual(result["names"], [{"anchorId": ANCHOR, "nickname": "主播甲"},
                                           {"anchorId": new_anchor, "nickname": "官方数字主播"}])
        self.assertEqual(self.grants.call_count, 2)
        query = self.api.calls[-1][1]
        self.assertEqual((query["start_time"], query["end_time"]), ("2026-12-07 00:00:00", QUERY_END))
        for omitted in ("未入当前授权目录", "qrcode", "open_id", TOKEN):
            self.assertNotIn(omitted, provider.encode(result, ensure_ascii=False).decode())

    def test_batches_more_than_legacy_handle_limit(self):
        handles = [f"handle{index:02}" for index in range(21)]
        result = self.capture([listed([authorization(handle) for handle in handles] + [authorization(handles[0])]),
                               listed([]), listed([]), listed([])])
        self.assertEqual(result["snapshot"]["status"], "ok")
        self.assertEqual(len(result["snapshot"]["identities"]), 21)
        self.assertEqual(result["snapshot"]["rooms"], [])
        self.assertEqual([json.loads(query["filtering"]) for _, query in self.api.calls[1:]],
                         [{"aweme_ids": handles[:10]}, {"aweme_ids": handles[10:20]}, {"aweme_ids": handles[20:]}])

    def test_missing_start_needs_active_state_or_actual_today_finish(self):
        auth = listed([authorization("a")])
        for missing in (None, "", "-"):
            with self.subTest(missing=missing):
                def reading(index, state, end):
                    return room(room_id=int(ROOM) + index, anchor_id=int(ANCHOR) + index, room_status=state,
                                room_create_time=missing, room_finish_time=end, anchor_nick=f"主播{index}")

                reports = listed([reading(0, "LIVING", QUERY_END), reading(1, "PAUSE", None),
                                  reading(2, "END", "2026-12-09 00:11:00"), reading(3, "END", "-"),
                                  reading(4, "END", "2026-12-09 00:00:00"), reading(5, "PREPARING", None)])
                result = self.capture([auth, reports])
                self.assertEqual(result["snapshot"]["status"], "ok")
                self.assertEqual([(row["startedAt"], row["state"]) for row in result["snapshot"]["rooms"]],
                                 [(None, "LIVING"), (None, "PAUSE"), (None, "END")])
                self.assertEqual([name["nickname"] for name in result["names"]], ["主播0", "主播1", "主播2"])
                legacy_api = FixtureApi([auth, listed([reading(0, "LIVING", QUERY_END)])])
                legacy = provider.capture(COMPANY, ACCOUNT, now=lambda: NOW,
                                          read_projected_grant=lambda *_: TOKEN, api_factory=lambda _: legacy_api)
                self.assertEqual(legacy["status"], "unknown")
        self.assert_unknown(self.capture([auth, listed([room(room_create_time="invalid time")])]))

    def test_duplicate_room_can_complete_missing_start_but_cannot_hide_conflict(self):
        auth = listed([authorization("a")])
        known = room(room_status="END", room_create_time="2026-12-09 00:05:00", room_finish_time="-")
        missing = room(room_status="END", room_create_time="-", room_finish_time="2026-12-09 00:15:00")
        for reports in ([known, missing], [missing, known]):
            result = self.capture([auth, listed(reports)])
            self.assertEqual(result["snapshot"]["status"], "ok")
            [merged] = result["snapshot"]["rooms"]
            self.assertEqual((merged["startedAt"], merged["endedAt"]),
                             (provider.parse_time(known["room_create_time"]), provider.parse_time(missing["room_finish_time"])))
        for conflict in (dict(missing, room_finish_time="2026-12-09 00:04:00"),
                         dict(missing, room_create_time="2026-12-09 00:03:00"),
                         dict(missing, room_status="PREPARING"),
                         dict(missing, anchor_id=int(ANCHOR) + 1)):
            self.assert_unknown(self.capture([auth, listed([known, conflict])]))

    def test_40000_resplits_from_first_page_and_never_leaks_partial_parent(self):
        with patch.object(provider, "PAGE_SIZE", 2):
            base = listed([authorization("a"), authorization("b")])
            partial = listed([room(), room(room_id=int(ROOM) + 1)], total=3)
            final = listed([room(room_status="END", room_finish_time="2026-12-09 00:08:00", anchor_nick="主播甲(ID:a)")])
            result = self.capture([base, partial, provider.ReportParameterError(), final, listed([])])
        queries = self.api.calls[1:]
        self.assertEqual([(json.loads(query["filtering"])["aweme_ids"], query["page"]) for _, query in queries],
                         [(["a", "b"], 1), (["a", "b"], 2), (["a"], 1), (["b"], 1)])
        self.assertEqual([(row["roomId"], row["state"]) for row in result["snapshot"]["rooms"]], [(ROOM, "END")])
        self.assert_unknown(self.capture([listed([authorization("a"), authorization("b")]),
                                         provider.ReportParameterError(), listed([room()]), provider.ReportParameterError()]))

    def test_unverified_suffix_and_evidence_conflicts_do_not_invent_identity(self):
        official = room(anchor_nick="同名(ID:a)")
        duplicate = dict(official, anchor_nick="同名(ID:b)")
        no_match = room(room_id=int(ROOM) + 1, anchor_id=int(ANCHOR) + 1, anchor_nick="外部主播(ID:A)")
        auth = listed([authorization("a"), authorization("b")])
        result = self.capture([auth, listed([official, duplicate, no_match])])
        self.assertEqual(result["snapshot"]["status"], "ok")
        self.assertEqual(result["snapshot"]["identities"], [{"handle": "a", "anchorId": None},
                                                            {"handle": "b", "anchorId": None}])
        self.assertEqual([row["handle"] for row in result["snapshot"]["rooms"]], [None, None])
        self.assertEqual([row["nickname"] for row in result["names"]], ["同名", "外部主播"])
        self.assert_unknown(self.capture([auth, listed([official, dict(official, room_status="PAUSE")])]))

    def test_empty_success_rechecks_grant_and_failures_do_not_publish_partial_rooms(self):
        empty = self.capture([listed([])])
        self.assertEqual(empty, {"snapshot": provider.snapshot(COMPANY, ACCOUNT, NOW, status="ok"), "names": []})
        self.assertEqual(len(self.api.calls), 1)
        self.assertEqual(self.grants.call_count, 2)
        auth = listed([authorization("a")])
        replies = [auth, listed([room()])]
        self.assert_unknown(self.capture(replies, grants=(TOKEN, "rotated-grant")))
        at = iter([provider.parse_time("2026-12-08 23:59:59")])
        self.assert_unknown(self.capture(replies, now=lambda: next(at, NOW)))
        self.assert_unknown(self.capture([auth, listed([room(advertiser_id="999")])]))
        self.assert_unknown(self.capture([auth, listed([room(anchor_nick=f"主播 {TOKEN}")])]))
        self.assert_unknown(self.capture([auth, listed([], total=1)]))
        self.assert_unknown(self.capture([auth, provider.RateLimited("60")]), retryAfterMs=60_000)
        self.assertEqual(len(self.api.calls), 2)


class TodayTransportTests(unittest.TestCase):
    def test_official_http_codes_carry_bounded_rate_signal_and_batch_rejection(self):
        with (patch.object(provider.ssl.SSLContext, "load_verify_locations", autospec=True),
              patch.object(provider.http.client, "HTTPSConnection", autospec=True) as connect):
            api = provider.OfficialApi(TOKEN)
            response = connect.return_value.getresponse.return_value
            response.__enter__.return_value = response
            response.getheader.side_effect = {"Retry-After": "120"}.get
            response.status = 429
            with self.assertRaises(provider.RateLimited) as limited:
                api.get(provider.ROOM_PATH, {})
            self.assertEqual(limited.exception.retry_after_ms, 60_000)
            response.getheader.side_effect = {}.get
            response.status = 200
            for code in (40100, 40110, 40130):
                response.read.return_value = json.dumps({"code": code}).encode()
                with self.subTest(code=code), self.assertRaises(provider.RateLimited) as limited:
                    api.get(provider.AUTH_PATH, {})
                self.assertEqual(limited.exception.retry_after_ms, 15_000)
            response.read.return_value = b'{"code":40102}'
            with self.assertRaises(provider.Unavailable) as failure:
                api.get(provider.AUTH_PATH, {})
            self.assertNotIsInstance(failure.exception, provider.RateLimited)
            response.read.return_value = b'{"code":40000}'
            with self.assertRaises(provider.ReportParameterError):
                api.get(provider.ROOM_PATH, {})
            with self.assertRaises(provider.Unavailable) as failure:
                api.get(provider.AUTH_PATH, {})
            self.assertNotIsInstance(failure.exception, provider.ReportParameterError)
            api.close()

    def test_new_socket_operation_uses_same_peer_check_and_one_scoped_request(self):
        result = {"snapshot": provider.snapshot(COMPANY, ACCOUNT, NOW), "names": []}
        today, other = Mock(return_value=result), Mock()
        for request, permitted in (({"operation": provider.TODAY_OPERATION, "accountId": ACCOUNT}, True),
                                   ({"operation": provider.TODAY_OPERATION, "accountId": int(ACCOUNT)}, False),
                                   ({"operation": provider.TODAY_OPERATION, "accountId": ACCOUNT, "company": COMPANY}, False)):
            with self.subTest(request=request), patch.object(provider, "verify_peer", autospec=True) as peer:
                caller, reader = socket.socketpair()
                with caller, reader:
                    today.reset_mock()
                    caller.sendall(json.dumps(request).encode() + b"\n")
                    caller.shutdown(socket.SHUT_WR)
                    provider.serve_once(reader, COMPANY, 9001, read_snapshot=other, read_directory=other, read_today=today)
                    reader.shutdown(socket.SHUT_WR)
                    with caller.makefile("rb") as stream:
                        message = stream.read()
                peer.assert_called_once_with(reader, COMPANY, 9001)
                other.assert_not_called()
                if permitted:
                    today.assert_called_once_with(COMPANY, ACCOUNT)
                    self.assertEqual(message, provider.encode(result, ensure_ascii=False) + b"\n")
                else:
                    today.assert_not_called()
                    self.assertEqual(message, b"")


if __name__ == "__main__":
    unittest.main()
