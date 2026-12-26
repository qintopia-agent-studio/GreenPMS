"""Offline protocol tests: no real PMS, credentials, model calls or business writes."""
import contextlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import stat
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.error

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "greenpms.py"
spec = importlib.util.spec_from_file_location("greenpms", SCRIPT)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
ENV = {"GREENPMS_BASE_URL": "https://pms.invalid", "GREENPMS_API_TOKEN": "test-secret-never-output",
       "GREENPMS_PROPERTY_ID": "property_test"}


def receipt(command="CHECK_OUT", status="EXECUTED"):
    return {"receiptId": "receipt_formal", "commandId": "command_formal", "commandType": command,
            "executionStatus": status, "businessCommitted": status == "EXECUTED",
            "result": {"orderId": "order_test", "status": "CHECKED_OUT"} if status == "EXECUTED" else None,
            "resourceRefs": ["order_test"], "factRefs": []}


def preview():
    return {"preview": {"previewId": "preview_test", "commandType": "CHECK_OUT", "effectHash": "a" * 64,
                        "effect": {"orderId": "order_test", "toStatus": "CHECKED_OUT"}},
            "receipt": {**receipt("PREVIEW:CHECK_OUT"), "receiptId": "receipt_preview", "commandId": "command_preview",
                        "result": {"preview": {"previewId": "preview_test"}}}}


class Response:
    def __init__(self, data, code=200):
        self.code = code
        self.raw = json.dumps(data).encode() if not isinstance(data, bytes) else data

    def read(self, limit):
        return self.raw[:limit]

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None


class Opener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        if not self.responses:
            raise AssertionError("Unexpected HTTP call")
        value = self.responses.pop(0)
        if isinstance(value, Exception):
            raise value
        return value


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.state = str(Path(self.temp.name) / "attempt.json")

    def test_knowledge_refresh_and_rollback_without_reinstall(self):
        def answer(revision, rules):
            return Response({"version": "fixture", "revision": revision, "paymentAllocationEnabled": False,
                             "allowedActions": [], "topics": [{"id": "order-search", "title": "订单", "rules": rules}]})
        opener = Opener(answer("r1", "旧规则"), answer("r2", "新规则"), answer("r1", "旧规则"),
                        Response({"error": "not available"}, 404), Response({}))
        for revision, rules in [("r1", "旧规则"), ("r2", "新规则"), ("r1", "旧规则")]:
            data = self.invoke(opener, "knowledge", "order-search")["data"]
            self.assertEqual((data["revision"], data["topics"][0]["rules"]), (revision, rules))
        self.assertFalse(self.invoke(opener, "knowledge", "order-search")["ok"])
        with self.assertRaises(cli.ClientError):
            self.invoke(opener, "knowledge", "order-search")
        for request, _ in opener.requests:
            self.assertEqual(request.get_method(), "GET")
            self.assertEqual(request.full_url,
                             "https://pms.invalid/api/v1/business-knowledge?propertyId=property_test&topic=order-search")

    def test_scoped_business_writes(self):
        opener = Opener(Response({"ok": True}))
        for body in ({"action": "CREATE_STAFF"}, {"action": "DELETE_MEMBER", "propertyId": "other"}):
            with self.assertRaises(cli.ClientError):
                self.invoke(opener, "business", "DELETE_MEMBER", "--input", json.dumps(body), "--confirmed")
        args = ("business", "DELETE_MEMBER", "--input", '{"action":"DELETE_MEMBER","targetId":"member_test"}')
        with self.assertRaises(cli.ClientError):
            self.invoke(opener, *args)
        self.assertFalse(opener.requests)
        self.invoke(opener, *args, "--confirmed")
        request = opener.requests[0][0]
        self.assertEqual(request.full_url, "https://pms.invalid/api/v1/account-management")
        self.assertEqual(json.loads(request.data)["propertyId"], ENV["GREENPMS_PROPERTY_ID"])

    def tearDown(self):
        self.temp.cleanup()

    def invoke(self, opener, *args, environment=None):
        return cli.run(cli.parser().parse_args(args), cli.Client(environment or ENV, opener))

    @staticmethod
    def lodging_result():
        shares = [
            {"allocationId": key, "amountMinor": value, "receipt": {
                "receiptId": "receipt_" + key, "reference": "bank_reference",
                "allocationId": key, "amountMinor": value, "beforeRemainingMinor": before,
                "remainingMinor": before + value, "actor": "admin"}}
            for key, value, before in (("first", 5800, 0), ("second", 3000, 5800))
        ]
        return {"reference": "bank_reference", "amountMinor": 8800, "targetOrderId": "target",
                "propertyId": ENV["GREENPMS_PROPERTY_ID"], "planHash": "a" * 64, "status": "COMPLETED",
                "shares": shares, "orderDueMinor": 0, "availableMinor": 0,
                "collectionReceipt": {**receipt("RECORD_COLLECTION"), "factId": "fact_lodging"}}

    def test_lodging_match_reads_receipts_after_dropped_confirmation(self):
        complete = self.lodging_result()
        opener = Opener(Response({**complete, "status": "READY"}),
                        urllib.error.URLError("response lost"), Response(complete))
        result = self.invoke(opener, "match-lodging", "bank_reference", "88.00", "target")
        self.assertTrue(result["businessVerified"])
        self.assertEqual([req.full_url.rsplit("/", 1)[-1] for req, _ in opener.requests],
                         ["preview", "confirm", "status"])
        self.assertEqual(json.loads(opener.requests[1][0].data), {"reference": "bank_reference",
                         "targetOrderId": "target", "amountMinor": 8800, "confirmed": True,
                         "expectedPlanHash": complete["planHash"]})

    def test_lodging_status_requires_all_receipts_and_both_balances(self):
        for field in ("availableMinor", "orderDueMinor", "collectionReceipt", "secondRelease"):
            complete = self.lodging_result()
            if field == "secondRelease":
                complete["shares"][1]["receipt"] = None
            else:
                del complete[field]
            opener = Opener(Response(complete))
            self.assertFalse(self.invoke(opener, "match-lodging", "bank_reference", "88", "target", "--status")["businessVerified"])
            self.assertTrue(opener.requests[0][0].full_url.endswith("/status"))

    def test_lodging_rejects_different_preview_property_and_invalid_precision(self):
        opener = Opener(Response({**self.lodging_result(), "propertyId": "other"}))
        with self.assertRaises(cli.ClientError):
            self.invoke(opener, "match-lodging", "bank_reference", "88", "target")
        self.assertEqual(len(opener.requests), 1)
        with self.assertRaises(cli.ClientError):
            self.invoke(Opener(), "match-lodging", "bank_reference", "88.001", "target")

    def prepare(self, opener=None, readback=True):
        args = ["prepare", "CHECK_OUT", "--input", '{"orderId":"order_test"}', "--state", self.state]
        if readback:
            args += ["--readback", "/api/v1/orders/{result.orderId}"]
        return self.invoke(opener or Opener(Response(preview())), *args)

    def commit(self, opener, confirmed=True):
        args = ["commit", "--state", self.state, "--reason", '{"code":"CHECK_OUT","note":"Guest checkout authorized"}']
        if confirmed:
            args.append("--confirmed")
        return self.invoke(opener, *args)

    def load(self):
        return json.loads(Path(self.state).read_text())

    def prepare_locked(self, command, effect, input_value):
        prepared = preview()
        prepared["preview"].update(commandType=command, effect=effect)
        prepared["receipt"]["commandType"] = "PREVIEW:" + command
        return self.invoke(Opener(Response(prepared)), "prepare", command,
                           "--input", json.dumps(input_value), "--state", self.state)

    def test_preview_is_not_business_success_and_repeated_prepare_does_not_start_another_flow(self):
        result = self.prepare()
        self.assertEqual(result["phase"], "PREPARED")
        self.assertFalse(result["businessVerified"])
        self.assertEqual(result["previewReceipt"]["commandType"], "PREVIEW:CHECK_OUT")
        before = self.load()
        self.prepare(Opener())
        self.assertEqual(self.load(), before)
        self.assertEqual(stat.S_IMODE(Path(self.state).stat().st_mode), 0o600)
        self.assertNotIn(ENV["GREENPMS_API_TOKEN"], Path(self.state).read_text())

    def test_commit_uses_exact_hash_and_scoped_property_then_reads_business_once(self):
        self.prepare()
        opener = Opener(Response(receipt()), Response({"order": {"id": "order_test", "status": "CHECKED_OUT"},
                                                     "stay": {"status": "COMPLETED"}}))
        result = self.commit(opener)
        self.assertEqual(result["phase"], "COMMITTED")
        self.assertFalse(result["businessVerified"])
        self.assertTrue(result["readback"]["ok"])
        request = opener.requests[0][0]
        payload = json.loads(request.data)
        self.assertEqual(payload["propertyId"], "property_test")  # PreviewDto has no propertyId.
        self.assertEqual(payload["expectedEffectHash"], "a" * 64)
        self.assertEqual(request.get_header("Idempotency-key"), self.load()["confirmKey"])
        self.assertTrue(opener.requests[1][0].full_url.endswith("/api/v1/orders/order_test"))
        replay = Opener(Response({"order": {"id": "order_test", "status": "CHECKED_OUT"}}))
        self.commit(replay)
        self.assertEqual([req.get_method() for req, _ in replay.requests], ["GET"])

    def test_commit_requires_effect_confirmation_without_a_post(self):
        self.prepare()
        with self.assertRaises(cli.ClientError) as error:
            self.commit(Opener(), confirmed=False)
        self.assertEqual(error.exception.code, "BUSINESS_CONFIRMATION_REQUIRED")
        self.assertEqual(self.load()["phase"], "PREPARED")

    def test_locked_reasons_are_copied_from_preview_and_mismatch_does_not_consume_attempt(self):
        cases = [
            ("CREATE_ORDER", {"quoteId": "quote_test"}, {"quoteId": "quote_test"},
             {"code": "CREATE_STANDARD_ORDER", "note": ""}),
            ("CREATE_ORDER", {"backfill": {"reason": "实际住宿补录"}},
             {"quoteId": "quote_test", "backfill": True, "backfillReason": "  实际住宿补录  "},
             {"code": "BACKFILL_STAY", "note": "实际住宿补录"}),
            ("CREATE_ORDER", {"temporaryOtherRoomArrangement": {"kind": "TEMPORARY_OTHER_ROOM"},
                              "temporaryOtherRoomReason": "经同事确认的临时安排"},
             {"quoteId": "quote_test", "temporaryOtherRoomReason": "经同事确认的临时安排"},
             {"code": "TEMPORARY_OTHER_ROOM", "note": "经同事确认的临时安排"}),
            ("COMPLETE_STAY", {"orderId": "order_test", "reasonNote": "同事确认客人实际住过且已离店"},
             {"orderId": "order_test", "actualStayCompletedConfirmed": True,
              "reasonNote": "  同事确认客人实际住过且已离店  "},
             {"code": "COMPLETE_STAY", "note": "同事确认客人实际住过且已离店"})
        ]
        for index, (command, effect, input_value, canonical) in enumerate(cases):
            with self.subTest(reason=canonical["code"]):
                self.state = str(Path(self.temp.name) / f"locked-{index}.json")
                prepared = self.prepare_locked(command, effect, input_value)
                self.assertEqual(prepared["confirmationReason"], canonical)
                before = Path(self.state).read_bytes()
                original = self.load()
                mismatch = {**canonical, "note": canonical["note"] + "改写说明"}
                opener = Opener()
                with self.assertRaises(cli.ClientError) as error:
                    self.invoke(opener, "commit", "--state", self.state, "--confirmed",
                                "--reason", json.dumps(mismatch), "--readback", "/api/v1/orders/{result.orderId}")
                self.assertEqual(error.exception.code, "LOCKED_REASON_MISMATCH")
                self.assertEqual(opener.requests, [])
                self.assertEqual(Path(self.state).read_bytes(), before)
                self.assertEqual(self.load()["phase"], "PREPARED")
                opener = Opener(Response(receipt(command)))
                result = self.invoke(opener, "commit", "--state", self.state, "--confirmed")
                self.assertEqual(result["phase"], "COMMITTED")
                payload = json.loads(opener.requests[0][0].data)
                self.assertEqual(payload["reason"], canonical)
                self.assertEqual(payload["expectedEffectHash"], original["preview"]["effectHash"])
                self.assertEqual(opener.requests[0][0].get_header("Idempotency-key"), original["confirmKey"])
                self.assertEqual(self.load()["clientVersion"], cli.VERSION)

    def test_locked_reason_cannot_supply_missing_business_confirmation(self):
        self.prepare_locked("COMPLETE_STAY", {"orderId": "order_test", "reasonNote": "真实住宿已结束"},
                            {"orderId": "order_test", "actualStayCompletedConfirmed": True, "reasonNote": "真实住宿已结束"})
        before = Path(self.state).read_bytes()
        with self.assertRaises(cli.ClientError) as error:
            self.invoke(Opener(), "commit", "--state", self.state)
        self.assertEqual(error.exception.code, "BUSINESS_CONFIRMATION_REQUIRED")
        self.assertEqual(Path(self.state).read_bytes(), before)
        state = self.load()
        state["input"].pop("actualStayCompletedConfirmed")
        Path(self.state).write_text(json.dumps(state))
        before = Path(self.state).read_bytes()
        with self.assertRaises(cli.ClientError) as error:
            self.invoke(Opener(), "commit", "--state", self.state, "--confirmed")
        self.assertEqual(error.exception.code, "ACTUAL_STAY_CONFIRMATION_REQUIRED")
        self.assertEqual(Path(self.state).read_bytes(), before)

    def test_locked_reason_equivalence_matches_javascript_without_erasing_unicode_text(self):
        # JS trim keeps U+0085 (Python's default strip removes it) and removes BOM.
        note = "verified stay\u0085"
        for command in ("COMPLETE_STAY", "CREATE_ORDER"):
            with self.subTest(command=command):
                self.state = str(Path(self.temp.name) / f"unicode-{command}.json")
                effect = {"reasonNote": note} if command == "COMPLETE_STAY" else {"backfill": {"reason": note}}
                input_value = ({"actualStayCompletedConfirmed": True, "reasonNote": note}
                               if command == "COMPLETE_STAY" else {"backfill": True, "backfillReason": note})
                code = "COMPLETE_STAY" if command == "COMPLETE_STAY" else "BACKFILL_STAY"
                canonical = {"code": code, "note": note}
                output = self.prepare_locked(command, effect, input_value)
                self.assertEqual(output["confirmationReason"], canonical)
                opener = Opener(Response(receipt(command)))
                result = self.invoke(opener, "commit", "--state", self.state, "--confirmed", "--reason",
                                     json.dumps({"code": code, "note": "\ufeff \t" + note + "\u00a0\u3000"}))
                self.assertEqual(result["phase"], "COMMITTED")
                self.assertEqual(json.loads(opener.requests[0][0].data)["reason"], canonical)

    def test_standard_and_temporary_order_reasons_keep_exact_note_matching(self):
        for index, (effect, canonical) in enumerate((
                ({"quoteId": "quote_test"}, {"code": "CREATE_STANDARD_ORDER", "note": ""}),
                ({"temporaryOtherRoomArrangement": {}, "temporaryOtherRoomReason": "confirmed arrangement"},
                 {"code": "TEMPORARY_OTHER_ROOM", "note": "confirmed arrangement"}))):
            self.state = str(Path(self.temp.name) / f"exact-{index}.json")
            self.prepare_locked("CREATE_ORDER", effect, {"quoteId": "quote_test"})
            before = Path(self.state).read_bytes()
            with self.assertRaises(cli.ClientError) as error:
                self.invoke(Opener(), "commit", "--state", self.state, "--confirmed", "--reason",
                            json.dumps({**canonical, "note": " " + canonical["note"] + " "}))
            self.assertEqual(error.exception.code, "LOCKED_REASON_MISMATCH")
            self.assertEqual(Path(self.state).read_bytes(), before)

    def test_generic_reason_nonempty_check_uses_server_whitespace_semantics(self):
        self.prepare(readback=False)
        before = Path(self.state).read_bytes()
        with self.assertRaises(cli.ClientError) as error:
            self.invoke(Opener(), "commit", "--state", self.state, "--confirmed", "--reason",
                        json.dumps({"code": "CHECK_OUT", "note": "\ufeff\u00a0"}))
        self.assertEqual(error.exception.code, "REASON_REQUIRED")
        self.assertEqual(Path(self.state).read_bytes(), before)
        opener = Opener(Response(receipt()))
        output = self.invoke(opener, "commit", "--state", self.state, "--confirmed", "--reason",
                             json.dumps({"code": "CHECK_OUT", "note": "\u0085"}))
        self.assertEqual(output["phase"], "COMMITTED")
        self.assertEqual(json.loads(opener.requests[0][0].data)["reason"]["note"], "\u0085")

    def test_missing_or_malformed_locked_reason_fails_closed_without_formal_post(self):
        cases = [
            ("CREATE_ORDER", {"backfill": {}}, {"backfill": True}),
            ("CREATE_ORDER", {"backfill": None}, {"backfill": True}),
            ("CREATE_ORDER", {}, {"backfill": True}),
            ("CREATE_ORDER", {"temporaryOtherRoomArrangement": {}}, {"temporaryOtherRoomReason": "confirmed"}),
            ("CREATE_ORDER", {}, {"temporaryOtherRoomReason": "confirmed"}),
            ("CREATE_ORDER", {"temporaryOtherRoomArrangement": {}, "temporaryOtherRoomReason": "x" * 201}, {}),
            ("COMPLETE_STAY", {"reasonNote": "  "}, {"actualStayCompletedConfirmed": True}),
            ("COMPLETE_STAY", {}, {"actualStayCompletedConfirmed": True}),
            ("COMPLETE_STAY", {"reasonNote": "<redacted>"}, {"actualStayCompletedConfirmed": True})
        ]
        for index, (command, effect, input_value) in enumerate(cases):
            with self.subTest(command=command, effect=effect):
                self.state = str(Path(self.temp.name) / f"missing-reason-{index}.json")
                with self.assertRaises(cli.ClientError) as error:
                    self.prepare_locked(command, effect, input_value)
                self.assertEqual(error.exception.code, "LOCKED_REASON_UNAVAILABLE")
                before = Path(self.state).read_bytes()
                with self.assertRaises(cli.ClientError) as error:
                    self.invoke(Opener(), "commit", "--state", self.state, "--confirmed")
                self.assertEqual(error.exception.code, "LOCKED_REASON_UNAVAILABLE")
                self.assertEqual(Path(self.state).read_bytes(), before)

    def test_other_commands_still_require_truthful_nonempty_reason(self):
        self.prepare(readback=False)
        before = Path(self.state).read_bytes()
        for supplied in (None, {"code": "CHECK_OUT", "note": "   "}):
            args = ["commit", "--state", self.state, "--confirmed"]
            if supplied is not None:
                args += ["--reason", json.dumps(supplied)]
            with self.assertRaises(cli.ClientError) as error:
                self.invoke(Opener(), *args)
            self.assertEqual(error.exception.code, "REASON_REQUIRED")
            self.assertEqual(Path(self.state).read_bytes(), before)

    def test_automatic_locked_reason_lost_response_preserves_exact_confirm_payload(self):
        self.prepare_locked("COMPLETE_STAY", {"orderId": "order_test", "reasonNote": "同事已确认真实住宿完成"},
                            {"orderId": "order_test", "actualStayCompletedConfirmed": True,
                             "reasonNote": "同事已确认真实住宿完成"})
        original = self.load()
        result = self.invoke(Opener(TimeoutError()), "commit", "--state", self.state, "--confirmed")
        self.assertEqual(result["phase"], "UNKNOWN")
        self.assertEqual(self.load()["confirmation"]["reason"],
                         {"code": "COMPLETE_STAY", "note": "同事已确认真实住宿完成"})
        self.invoke(Opener(), "commit", "--state", self.state, "--confirmed")
        recovery = Opener(Response(receipt("COMPLETE_STAY")))
        result = self.invoke(recovery, "recover", "--state", self.state)
        self.assertEqual(result["phase"], "COMMITTED")
        self.assertIn(original["confirmKey"], recovery.requests[0][0].full_url)
        self.assertEqual(recovery.requests[0][0].get_method(), "GET")

    def test_lost_confirm_response_preserves_original_identity_and_never_reposts(self):
        self.prepare()
        original = self.load()
        output = self.commit(Opener(TimeoutError("secret " + ENV["GREENPMS_API_TOKEN"])))
        self.assertEqual(output["phase"], "UNKNOWN")
        self.assertNotIn(ENV["GREENPMS_API_TOKEN"], json.dumps(output))
        self.commit(Opener())
        recovery = Opener(Response(receipt()), Response({"order": {"status": "CHECKED_OUT"}}))
        recovered = self.invoke(recovery, "recover", "--state", self.state)
        self.assertEqual(recovered["phase"], "COMMITTED")
        self.assertEqual(recovery.requests[0][0].get_method(), "GET")
        self.assertIn(original["confirmKey"], recovery.requests[0][0].full_url)
        self.assertNotIn(original["previewKey"], recovery.requests[0][0].full_url)

    def test_explicit_resolve_uses_own_key_and_original_identity_then_closes_attempt(self):
        self.prepare(readback=False)
        self.commit(Opener(TimeoutError()))
        saved = self.load()
        unknown = self.invoke(Opener(Response({"executionStatus": "UNKNOWN", "businessCommitted": False})),
                              "recover", "--state", self.state)
        self.assertEqual(unknown["phase"], "UNKNOWN")
        resolver = Opener(Response(receipt(status="NOT_EXECUTED")))
        output = self.invoke(resolver, "resolve", "--state", self.state)
        self.assertEqual(output["phase"], "NOT_EXECUTED")
        request = resolver.requests[0][0]
        self.assertEqual(request.get_header("Idempotency-key"), saved["resolveKey"])
        self.assertEqual(json.loads(request.data)["idempotencyKey"], saved["confirmKey"])
        self.commit(Opener())

    def test_misidentified_receipt_never_reports_formal_success(self):
        self.prepare()
        output = self.commit(Opener(Response(receipt("PREVIEW:CHECK_OUT"))))
        self.assertEqual(output["phase"], "UNKNOWN")
        self.assertEqual(output["response"]["clientError"]["code"], "RECEIPT_IDENTITY_MISMATCH")
        self.assertNotIn("receipt", self.load())

    def test_wrong_order_receipt_stays_unknown_without_reading_the_other_order(self):
        self.prepare()
        original = self.load()
        wrong = receipt()
        wrong["result"]["orderId"] = "another_guests_order"
        opener = Opener(Response(wrong))
        output = self.commit(opener)
        self.assertEqual(output["phase"], "UNKNOWN")
        self.assertEqual(output["response"]["clientError"]["code"], "TARGET_IDENTITY_MISMATCH")
        self.assertNotIn("receipt", self.load())
        self.assertNotIn("readback", output)
        self.assertEqual(len(opener.requests), 1)
        self.commit(Opener())  # Uncertain identity never permits another POST.
        recovery = Opener(Response(wrong))
        recovered = self.invoke(recovery, "recover", "--state", self.state)
        self.assertEqual(recovered["phase"], "UNKNOWN")
        self.assertNotIn("readback", recovered)
        self.assertIn(original["confirmKey"], recovery.requests[0][0].full_url)

    def test_conversion_can_return_new_membership_ids_for_the_same_existing_targets(self):
        command = "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP"
        prepared = preview()
        prepared["preview"]["commandType"] = command
        prepared["receipt"]["commandType"] = "PREVIEW:" + command
        self.invoke(Opener(Response(prepared)), "prepare", command,
                    "--input", '{"orderId":"order_test","memberId":"member_test"}', "--state", self.state)
        converted = receipt(command)
        converted["result"].update({"memberId": "member_test", "membershipOrderId": "new_membership",
                                    "entitlementLotId": "new_lot", "factId": "new_fact"})
        result = self.invoke(Opener(Response(converted)), "commit", "--state", self.state, "--confirmed",
                             "--reason", '{"code":"STAFF_CORRECTION","note":"Conversion authorized"}')
        self.assertEqual(result["phase"], "COMMITTED")
        self.assertEqual(result["receipt"]["result"]["membershipOrderId"], "new_membership")

    def test_missing_or_empty_formal_result_remains_unknown(self):
        for index, invalid in enumerate((None, [], {}, "missing")):
            with self.subTest(result=invalid):
                self.state = str(Path(self.temp.name) / f"invalid-result-{index}.json")
                self.prepare()
                broken = receipt()
                if invalid == "missing":
                    broken.pop("result")
                else:
                    broken["result"] = invalid
                result = self.commit(Opener(Response(broken)))
                self.assertEqual(result["phase"], "UNKNOWN")
                self.assertNotIn("receipt", self.load())
                self.assertNotIn("readback", result)

    def test_incomplete_http_response_keeps_attempt_unknown_without_partial_body_leak(self):
        self.prepare()
        original = self.load()
        for error in (http.client.IncompleteRead(ENV["GREENPMS_API_TOKEN"].encode(), 200),
                      http.client.BadStatusLine(ENV["GREENPMS_API_TOKEN"])):
            with self.subTest(exception=type(error).__name__):
                if self.load()["phase"] == "PREPARED":
                    result = self.commit(Opener(error))
                else:
                    result = self.invoke(Opener(error), "recover", "--state", self.state)
                self.assertEqual(result["phase"], "UNKNOWN")
                self.assertEqual(result["response"]["error"]["code"], "TRANSPORT_UNCERTAIN")
                self.assertEqual(self.load()["confirmKey"], original["confirmKey"])
                self.assertNotIn(ENV["GREENPMS_API_TOKEN"], json.dumps(result))
                self.assertNotIn(ENV["GREENPMS_API_TOKEN"], Path(self.state).read_text())
        self.commit(Opener())

    def test_total_deadline_interrupts_continuously_progressing_body_and_restores_timer(self):
        self.prepare()
        class SlowBody(Response):
            chunks = 0
            def read(self, limit):
                # Progress occurs much more often than the socket timeout, but
                # the total response time still exceeds the one-second deadline.
                for _ in range(30):
                    time.sleep(0.1)
                    self.chunks += 1
                return super().read(limit)
        slow = SlowBody(receipt())
        previous_handler = signal.getsignal(signal.SIGALRM)
        previous_timer = signal.getitimer(signal.ITIMER_REAL)
        observed = []
        handler = lambda _signum, _frame: observed.append(True)
        try:
            signal.signal(signal.SIGALRM, handler)
            signal.setitimer(signal.ITIMER_REAL, 10, 4)
            result = self.invoke(Opener(slow), "commit", "--state", self.state, "--confirmed",
                                 "--reason", '{"code":"CHECK_OUT","note":"Confirmed checkout"}',
                                 environment={**ENV, "GREENPMS_HTTP_TIMEOUT_SECONDS": "1"})
            self.assertEqual(result["phase"], "UNKNOWN")
            self.assertEqual(result["response"]["error"]["code"], "TRANSPORT_UNCERTAIN")
            self.assertLess(slow.chunks, 30)
            self.assertIs(signal.getsignal(signal.SIGALRM), handler)
            remaining, interval = signal.getitimer(signal.ITIMER_REAL)
            self.assertGreater(remaining, 7)
            self.assertLess(remaining, 10)
            self.assertEqual(interval, 4)
            self.assertEqual(observed, [])
            self.assertNotIn(ENV["GREENPMS_API_TOKEN"], json.dumps(result))
            self.assertEqual(self.load()["phase"], "UNKNOWN")
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous_handler)
            signal.setitimer(signal.ITIMER_REAL, *previous_timer)

    def test_nonmain_thread_fails_before_http_instead_of_losing_deadline(self):
        opener = Opener(Response({"subjectId": "subject_test"}))
        errors = []
        def worker():
            try:
                cli.Client(ENV, opener).request("GET", "/api/v1/me")
            except cli.ClientError as error:
                errors.append(error.code)
        thread = threading.Thread(target=worker)
        thread.start()
        thread.join(timeout=2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, ["DEADLINE_REQUIRES_MAIN_THREAD"])
        self.assertEqual(opener.requests, [])

    def test_earlier_process_alarm_is_preserved_without_sending_http(self):
        previous_handler = signal.getsignal(signal.SIGALRM)
        previous_timer = signal.getitimer(signal.ITIMER_REAL)
        handler = lambda _signum, _frame: None
        opener = Opener(Response({"subjectId": "subject_test"}))
        try:
            signal.signal(signal.SIGALRM, handler)
            signal.setitimer(signal.ITIMER_REAL, 5, 2)
            with self.assertRaises(cli.ClientError) as error:
                cli.Client(ENV, opener).request("GET", "/api/v1/me")
            self.assertEqual(error.exception.code, "DEADLINE_CONFLICT")
            self.assertEqual(opener.requests, [])
            self.assertIs(signal.getsignal(signal.SIGALRM), handler)
            remaining, interval = signal.getitimer(signal.ITIMER_REAL)
            self.assertGreater(remaining, 4)
            self.assertEqual(interval, 2)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous_handler)
            signal.setitimer(signal.ITIMER_REAL, *previous_timer)

    def test_preview_timeout_reuses_preview_key_and_original_input(self):
        first = Opener(urllib.error.URLError("credential " + ENV["GREENPMS_API_TOKEN"]))
        output = self.prepare(first)
        self.assertEqual(output["phase"], "PREVIEW_UNKNOWN")
        second = Opener(Response(preview()))
        self.prepare(second)
        self.assertEqual(first.requests[0][0].get_header("Idempotency-key"), second.requests[0][0].get_header("Idempotency-key"))
        self.assertEqual(first.requests[0][0].data, second.requests[0][0].data)
        with self.assertRaises(cli.ClientError) as error:
            self.invoke(Opener(), "prepare", "CHECK_OUT", "--input", '{"orderId":"other_order"}', "--state", self.state)
        self.assertEqual(error.exception.code, "STATE_REQUEST_MISMATCH")

    def test_context_change_rejected_before_http(self):
        self.prepare()
        for changed in ({"GREENPMS_PROPERTY_ID": "other"}, {"GREENPMS_BASE_URL": "https://other.invalid"},
                        {"GREENPMS_API_TOKEN": "another-credential"}):
            with self.assertRaises(cli.ClientError) as error:
                self.invoke(Opener(), "recover", "--state", self.state, environment={**ENV, **changed})
            self.assertEqual(error.exception.code, "STATE_CONTEXT_MISMATCH")

    def test_symlink_public_state_and_concurrent_state_are_rejected(self):
        target = Path(self.temp.name) / "target"
        target.write_text("preserve")
        Path(self.state).symlink_to(target)
        with self.assertRaises(cli.ClientError):
            self.prepare()
        self.assertEqual(target.read_text(), "preserve")
        Path(self.state).unlink()
        self.prepare()
        os.chmod(self.state, 0o644)
        with self.assertRaises(cli.ClientError):
            self.commit(Opener())
        os.chmod(self.state, 0o600)
        with cli.State(self.state).locked():
            with self.assertRaises(cli.ClientError) as error:
                self.commit(Opener())
            self.assertEqual(error.exception.code, "STATE_BUSY")

    def test_redirect_and_error_payload_never_expose_credentials(self):
        client = cli.Client(ENV, Opener(Response(b"ignored", 302)))
        output = client.request("GET", "/api/v1/me")
        self.assertEqual(output["error"]["code"], "REDIRECT_REJECTED")
        self.assertIsNone(cli.NoRedirect().redirect_request(None, None, 302, "", {}, "https://evil.invalid"))
        error = urllib.error.HTTPError("https://pms.invalid", 403, ENV["GREENPMS_API_TOKEN"], {},
                                       io.BytesIO(json.dumps({"message": ENV["GREENPMS_API_TOKEN"], "authorization": "hidden"}).encode()))
        output = cli.Client(ENV, Opener(error)).request("GET", "/api/v1/me")
        self.assertNotIn(ENV["GREENPMS_API_TOKEN"], json.dumps(output))
        self.assertEqual(output["data"]["authorization"], "<redacted>")

    def test_unsafe_urls_and_credential_inputs_rejected(self):
        for path in ("https://evil.invalid/api/v1/me", "//evil.invalid/api/v1/me", "/api/v1/../auth", "/api/v1/%2e%2e/auth"):
            with self.assertRaises(cli.ClientError):
                cli.Client(ENV, Opener()).request("GET", path)
        for value in ({"tokenSecret": "new-secret"}, {"nested": {"note": ENV["GREENPMS_API_TOKEN"]}}):
            with self.assertRaises(cli.ClientError):
                self.invoke(Opener(), "prepare", "CHECK_OUT", "--input", json.dumps(value), "--state", self.state)
        self.assertFalse(Path(self.state).exists())
        with self.assertRaises(cli.ClientError):
            self.invoke(Opener(), "prepare", "CHECK_OUT", "--input", '{"orderId":"order_test"}', "--state", self.state,
                        "--readback", "/api/v1/orders/" + ENV["GREENPMS_API_TOKEN"])
        self.assertFalse(Path(self.state).exists())

    def test_credential_keys_and_encoded_paths_or_queries_are_rejected_before_http(self):
        token = ENV["GREENPMS_API_TOKEN"]
        encoded = "".join("%{:02X}".format(ord(char)) for char in token)
        for value in ({token: "value"}, {"nested": {encoded: "value"}}, {"note": encoded}):
            with self.subTest(input=value), self.assertRaises(cli.ClientError) as error:
                self.invoke(Opener(), "prepare", "CHECK_OUT", "--input", json.dumps(value), "--state", self.state)
            self.assertEqual(error.exception.code, "CREDENTIAL_INPUT_REJECTED")
            self.assertFalse(Path(self.state).exists())
        for path, query in (("/api/v1/orders/" + encoded, {}), ("/api/v1/orders", {encoded: "value"}),
                            ("/api/v1/orders", {"search": encoded})):
            with self.subTest(path=path, query=query), self.assertRaises(cli.ClientError) as error:
                cli.Client(ENV, Opener()).request("GET", path, query=query)
            self.assertEqual(error.exception.code, "CREDENTIAL_INPUT_REJECTED")

    def test_raw_and_encoded_credential_response_keys_and_values_never_reach_output_or_state(self):
        token = ENV["GREENPMS_API_TOKEN"]
        encoded = "".join("%{:02X}".format(ord(char)) for char in token)
        echoed = preview()
        echoed["preview"]["effect"].update({token: "raw key", "nested": {encoded: "encoded key"},
                                           "note": "echo=" + encoded})
        output = self.prepare(Opener(Response(echoed)))
        self.assertEqual(output["phase"], "PREPARED")
        for serialized in (json.dumps(output), Path(self.state).read_text()):
            self.assertNotIn(token, serialized)
            self.assertNotIn(encoded, serialized)
            self.assertIn("<redacted>", serialized)

    def test_invalid_preview_receipt_never_enables_confirmation(self):
        wrong = preview()
        wrong["receipt"]["result"]["preview"]["previewId"] = "another_preview"
        output = self.prepare(Opener(Response(wrong)))
        self.assertEqual(output["phase"], "PREVIEW_UNKNOWN")
        with self.assertRaises(cli.ClientError) as error:
            self.commit(Opener())
        self.assertEqual(error.exception.code, "PREVIEW_REQUIRED")

    def test_quote_is_single_stage_and_recovery_is_not_booking(self):
        quote = {"quoteId": "quote_test", "propertyId": "property_test"}
        quoted_receipt = {**receipt("CREATE_QUOTE"), "result": {"quote": quote}}
        opener = Opener(Response({"quote": quote, "receipt": quoted_receipt}))
        output = self.invoke(opener, "quote", "--input", '{"inventoryUnitId":"room_test"}', "--state", self.state)
        self.assertEqual(output["quote"], quote)
        self.assertEqual(output["commandType"], "CREATE_QUOTE")
        self.assertFalse(output["businessVerified"])
        self.assertTrue(opener.requests[0][0].full_url.endswith("/api/v1/quotes"))
        repeated = self.invoke(Opener(), "quote", "--input", '{"inventoryUnitId":"room_test"}', "--state", self.state)
        self.assertEqual(repeated["quote"], quote)
        with self.assertRaises(cli.ClientError):
            self.commit(Opener())

    def test_readback_failure_keeps_committed_receipt_without_resubmission(self):
        self.prepare()
        result = self.commit(Opener(Response(receipt()), Response({"code": "INTERNAL_ERROR"}, 500)))
        self.assertEqual(result["phase"], "COMMITTED")
        self.assertFalse(result["readback"]["ok"])
        self.assertEqual(self.load()["receipt"]["receiptId"], "receipt_formal")
        self.assertFalse(result["businessVerified"])

    def test_fields_projection_prunes_nested_guest_details(self):
        data = {"orders": [{"id": "order_test", "guest": {"nickname": "guest", "phone": "private"}}], "nextCursor": None}
        self.assertEqual(cli.select_fields(data, "orders.id,orders.guest.nickname,nextCursor"),
                         {"orders": [{"id": "order_test", "guest": {"nickname": "guest"}}], "nextCursor": None})

    def test_fields_projection_preserves_non_success_api_errors_without_credentials(self):
        body = {"code": "VALIDATION_ERROR", "message": "propertyId is required", "details": {
            "errorMessages": ["missing propertyId"], "debugEcho": ENV["GREENPMS_API_TOKEN"]}}
        opener = Opener(Response(body, 400))
        result = self.invoke(opener, "get", "/api/v1/orders", "--query", '{"query":"302","pageSize":100}',
                             "--fields", "orders.id,orders.status,nextCursor")
        self.assertFalse(result["ok"])
        self.assertEqual(result["http"]["status"], 400)
        self.assertEqual(result["data"]["message"], "propertyId is required")
        self.assertEqual(result["data"]["details"]["errorMessages"], ["missing propertyId"])
        self.assertEqual(result["data"]["details"]["debugEcho"], "<redacted>")
        self.assertNotIn(ENV["GREENPMS_API_TOKEN"], json.dumps(result))
        self.assertNotIn("propertyId=", opener.requests[0][0].full_url)

    def test_schema_output_contains_only_requested_command_and_no_response_union(self):
        selected = {"type": "object", "properties": {"commandType": {"const": "CHECK_OUT"}, "input": {"$ref": "#/components/schemas/Input"}}}
        unrelated = {"type": "object", "properties": {"commandType": {"const": "ISSUE_TOKEN"}, "input": {"type": "object"}}}
        document = {"components": {"schemas": {"Input": {"type": "object", "properties": {"orderId": {"type": "string"}}}}}, "paths": {}}
        for path in ("/api/v1/command-previews", "/api/v1/command-previews/{previewId}/confirm"):
            document["paths"][path] = {"post": {"requestBody": {"content": {"application/json": {"schema": {"anyOf": [selected, unrelated]}}}},
                                                "responses": {"200": {"large": "response union"}}}}
        output = cli.compact_schema(document, "CHECK_OUT")
        self.assertNotIn("ISSUE_TOKEN", json.dumps(output))
        self.assertNotIn("response union", json.dumps(output))
        self.assertIn("#/components/schemas/Input", output["referencedSchemas"])

    def test_schema_batch_fetches_once_and_single_command_retains_original_shape(self):
        branches = [{"type": "object", "properties": {"commandType": {"const": command},
                     "input": {"type": "object", "properties": {"orderId": {"type": "string"}}}}}
                    for command in ("CHECK_IN", "CHECK_OUT", "COMPLETE_STAY", "ISSUE_TOKEN")]
        document = {"paths": {}}
        for path in ("/api/v1/command-previews", "/api/v1/command-previews/{previewId}/confirm"):
            document["paths"][path] = {"post": {"requestBody": {"content": {"application/json": {
                "schema": {"anyOf": branches}}}}, "responses": {"200": {"unrelated": "large response"}}}}
        opener = Opener(Response(document))
        result = self.invoke(opener, "schema", "CHECK_IN", "CHECK_OUT", "COMPLETE_STAY", "CHECK_OUT")
        self.assertEqual(len(opener.requests), 1)
        self.assertEqual([item["commandType"] for item in result["data"]["commands"]],
                         ["CHECK_IN", "CHECK_OUT", "COMPLETE_STAY"])
        self.assertNotIn("ISSUE_TOKEN", json.dumps(result))
        self.assertNotIn("large response", json.dumps(result))
        single = self.invoke(Opener(Response(document)), "schema", "CHECK_OUT")
        self.assertEqual(single["data"], cli.compact_schema(document, "CHECK_OUT"))
        self.assertNotIn("commands", single["data"])

    def test_main_does_not_print_credential_bearing_exceptions(self):
        with mock.patch.dict(os.environ, ENV, clear=True), mock.patch.object(cli, "run", side_effect=ValueError(ENV["GREENPMS_API_TOKEN"])):
            stream = io.StringIO()
            with contextlib.redirect_stdout(stream):
                self.assertEqual(cli.main(["me"]), 2)
            self.assertNotIn(ENV["GREENPMS_API_TOKEN"], stream.getvalue())


if __name__ == "__main__":
    unittest.main()
