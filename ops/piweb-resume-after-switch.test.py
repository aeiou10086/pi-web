import base64
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from email.message import Message
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch
from urllib.error import HTTPError


spec = importlib.util.spec_from_file_location(
    "switch_resume", Path(__file__).with_name("piweb-resume-after-switch.py")
)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def row(sid, entry="entry1"):
    return {"id": sid, "userEntryId": entry}


def ready(*running):
    return {helper.CAPABILITY: [], "runningSessionIds": list(running)}


def active(**changes):
    return {"running": True, "state": {
        "isStreaming": True, "isPromptRunning": True, "isCompacting": False,
        "isBashRunning": False, "autoRetry": None, "pendingMessageCount": 0,
        "queuedMessages": {"steering": [], "followUp": []}, **changes,
    }}


def context():
    return {"context": {
        "messages": [{"role": role} for role in ("user", "assistant", "user", "toolResult")],
        "entryIds": ["old", "answer", "latest", "tool"],
    }}


class Clock:
    now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class ScriptedClient:
    def __init__(self, script):
        self.script = iter(script)
        self.posts = []

    def next(self, method, path):
        expected_method, expected_path, result = next(self.script)
        assert (method, path) == (expected_method, expected_path)
        if isinstance(result, Exception):
            raise result
        return result

    def get(self, path, *, timeout=helper.IO_TIMEOUT):
        assert 0 < timeout <= helper.IO_TIMEOUT
        return self.next("GET", path)

    def post(self, path, payload):
        self.posts.append((path, payload))
        return self.next("POST", path)

    @contextmanager
    def open(self, path, **kwargs):
        stream = self.next("SSE", path)
        try:
            yield stream
        finally:
            stream.closed = True

    def assert_finished(self):
        assert next(self.script, None) is None


class Stream:
    def __init__(self, clock, *chunks):
        self.clock = clock
        self.chunks = iter(chunks)
        self.closed = False
        self.headers = Message()
        self.headers["Content-Type"] = "text/event-stream; charset=utf-8"

    def read1(self, limit):
        chunk = next(self.chunks, None)
        if chunk is None:
            self.clock.sleep(helper.SSE_DRAIN)
            raise TimeoutError("secret text")
        return chunk


CONNECTED = b'data: {"type":"connected","isStreaming":true}\r\n\r\n'


class SwitchResumeTests(TestCase):
    def setUp(self):
        self.clock = Clock()
        # A failed mock must never fall through to a real connection.
        for mock in (patch.object(helper, "time", self.clock),
                     patch("socket.create_connection", side_effect=AssertionError("network forbidden"))):
            mock.start()
            self.addCleanup(mock.stop)

    def test_authoritative_snapshot_filters_exclusions_duplicates_and_bad_ids(self):
        self.assertEqual(helper.RUNNING, "/api/agent/running?forSwitch=1")
        excluded = helper.excluded_ids({"PIWEB_RESUME_EXCLUDE": " first, second \n third", "PI_SESSION_ID": "self"})
        client = ScriptedClient([("GET", helper.RUNNING, {
            helper.CAPABILITY: [row("first"), row("second"), row("third"), row("self"),
                                row("../escape"), row("new"), row("x%2Fy"), row("bad-entry", "a/b"),
                                row("safe", "e0"), row("safe", "e1"), None],
            "runningSessionIds": ["legacy"],
        })])
        self.assertEqual(helper.snapshot(client, excluded), [row("self"), row("safe", "e0")])
        client.assert_finished()

    def test_present_but_malformed_capability_does_not_use_legacy(self):
        client = ScriptedClient([("GET", helper.RUNNING, {
            helper.CAPABILITY: None, "runningSessionIds": ["old"],
        })])
        self.assertEqual(helper.snapshot(client, set()), [])
        client.assert_finished()

    def test_legacy_filters_and_rechecks_after_passive_snapshot(self):
        ids = ["not-streaming", "not-prompt", "compact", "bash", "retry", "pending", "queued",
               "settled", "keep", "keep", "suppressed", "excluded", "../bad"]
        script = [("GET", helper.RUNNING, {
            "runningSessionIds": ids, "completionNotificationSuppressedSessionIds": ["suppressed"],
        })]
        for sid, changes in zip(ids, ({"isStreaming": False}, {"isPromptRunning": False},
                                     {"isCompacting": True}, {"isBashRunning": True},
                                     {"autoRetry": {"attempt": 1}}, {"pendingMessageCount": 1},
                                     {"queuedMessages": {"followUp": ["secret queue"]}})):
            script.append(("GET", f"/api/agent/{sid}", active(**changes)))
        for sid, recheck in (("settled", {"running": False}), ("keep", active())):
            stream = Stream(self.clock, b":\n\n" + CONNECTED[:12], CONNECTED[12:],
                            b'data: {"type":"extension_ui_request",\n'
                            b'data: "method":"setWidget","text":"secret"}\n\n')
            script.extend([
                ("GET", f"/api/agent/{sid}", active()),
                ("GET", f"/api/sessions/{sid}/context?tail=50&deferMedia=1&deferThinking=1", context()),
                ("SSE", f"/api/agent/{sid}/events", stream),
                ("GET", f"/api/agent/{sid}", recheck),
            ])
        client = ScriptedClient(script)
        self.assertEqual(helper.snapshot(client, {"excluded"}), [row("keep", "latest")])
        client.assert_finished()

    def test_sse_rejects_dialogs_no_connected_and_incomplete_frames(self):
        cases = [
            (CONNECTED, b'data: {"type":"extension_ui_request","method":"' + method + b'"}\n\n')
            for method in (b"select", b"confirm", b"input", b"editor", b"custom")
        ] + [(b":\n\n",), (CONNECTED, b"data: {"), (CONNECTED, b"")]
        for chunks in cases:
            with self.subTest(chunks=chunks):
                stream = Stream(self.clock, *chunks)
                client = ScriptedClient([("SSE", "/api/agent/s/events", stream)])
                self.assertFalse(helper.passive_dialog_check(client, "s"))
                self.assertTrue(stream.closed)
                client.assert_finished()

    def test_latest_invalid_user_entry_does_not_fall_back_to_an_older_prompt(self):
        history = context()
        history["context"]["entryIds"][2] = "../bad"
        self.assertIsNone(helper.latest_user_entry(history))

    def test_resume_waits_and_refreshes_running_without_retrying_ambiguous_post(self):
        client = ScriptedClient([
            ("GET", helper.RUNNING, ConnectionRefusedError()),
            ("GET", helper.RUNNING, {"runningSessionIds": []}),
            ("GET", helper.RUNNING, ready("already")),
            ("GET", helper.RUNNING, ready()),
            ("POST", "/api/agent/ambiguous", http.client.RemoteDisconnected("secret response")),
            ("GET", helper.RUNNING, ready("later-busy")),
            ("GET", helper.RUNNING, ready()),
            ("POST", "/api/agent/ok", {"success": True, "data": {"resumed": True}}),
            ("GET", helper.RUNNING, ready()),
            ("POST", "/api/agent/stale", {"success": True, "data": {"resumed": False, "reason": "secret"}}),
        ])
        rows = helper.candidates([row("already"), row("ambiguous"), row("ambiguous", "other"),
                                  row("later-busy"), row("ok", "e2"), row("stale")], set())
        self.assertEqual(helper.resume(client, rows), {
            "sent": 1, "skipped": 1, "post_non_2xx": 0, "post_uncertain": 1, "running": 2, "not_ready": 0,
        })
        self.assertEqual(client.posts, [
            ("/api/agent/ambiguous", {"type": "prompt", "message": "继续", "resumeAfterSwitchFrom": "entry1"}),
            ("/api/agent/ok", {"type": "prompt", "message": "继续", "resumeAfterSwitchFrom": "e2"}),
            ("/api/agent/stale", {"type": "prompt", "message": "继续", "resumeAfterSwitchFrom": "entry1"}),
        ])
        client.assert_finished()

    def test_old_target_or_missing_running_list_never_posts(self):
        for response in ({"runningSessionIds": []}, {helper.CAPABILITY: []}):
            self.clock.now = 0
            client = ScriptedClient([("GET", helper.RUNNING, response)] * 2)
            with patch.object(helper, "READY_TIMEOUT", 0.5):
                self.assertEqual(helper.resume(client, [row("s")])["not_ready"], 1)
            client.assert_finished()
            self.assertEqual(client.posts, [])
            self.assertEqual(self.clock.now, 0.5)

    def test_auth_error_does_not_repeat_guess(self):
        failure = HTTPError("ignored", 401, "secret text", None, io.BytesIO())
        self.addCleanup(failure.close)
        client = ScriptedClient([("GET", helper.RUNNING, failure)])
        self.assertEqual(helper.resume(client, [row("s")])["not_ready"], 1)
        client.assert_finished()

    def test_urllib_post_is_loopback_basic_auth_no_proxy_no_redirect(self):
        with patch("socket.socket") as socket_mock, patch.object(helper, "build_opener") as factory:
            client = helper.LoopbackClient(1234, b"secret")
            opening = factory.return_value.open
            opening.return_value.__enter__.return_value = io.BytesIO(b'{"success":true}')
            client.post("/api/agent/s", {"message": "继续"})
            request = opening.call_args.args[0]
            self.assertEqual(request.full_url, "http://127.0.0.1:1234/api/agent/s")
            self.assertEqual(request.get_method(), "POST")
            self.assertEqual(request.get_header("Authorization"), "Basic " + base64.b64encode(b"pi:secret").decode())
            self.assertEqual(json.loads(request.data), {"message": "继续"})
            proxy, redirect, _ = factory.call_args.args
            self.assertEqual(proxy.proxies, {})
            self.assertIsNone(redirect.redirect_request(request, None, 302, None, {}, "http://other/"))
            socket_mock.assert_not_called()

    def test_cli_resume_reads_stdin_and_omits_guard_reason(self):
        records = json.dumps([row("self"), row("excluded"), row("stale")]).encode()
        output, errors = io.StringIO(), io.StringIO()
        client = ScriptedClient([
            ("GET", helper.RUNNING, ready()),
            ("POST", "/api/agent/self", {"success": True}),
            ("GET", helper.RUNNING, ready()),
            ("POST", "/api/agent/stale", {"success": True, "data": {"resumed": False, "reason": "secret"}}),
        ])
        with patch.object(helper, "open", create=True, return_value=io.BytesIO(b"secret password")), \
                patch.object(helper, "LoopbackClient", return_value=client), \
                patch.dict(os.environ, {"PI_SESSION_ID": "self", "PIWEB_RESUME_EXCLUDE": "excluded"}, clear=True), \
                patch.object(helper.sys, "stdin", io.TextIOWrapper(io.BytesIO(records))), \
                redirect_stdout(output), redirect_stderr(errors):
            self.assertEqual(helper.run(["resume", "1234", "secret path"]), 0)
        self.assertEqual(output.getvalue(), "")
        self.assertIn("sent=1 skipped=1", errors.getvalue())
        self.assertNotIn("secret", errors.getvalue())
        client.assert_finished()

    def test_cli_snapshot_error_is_redacted_and_prints_json(self):
        output, errors = io.StringIO(), io.StringIO()
        client = ScriptedClient([("GET", helper.RUNNING, ValueError("secret response"))])
        with patch.object(helper, "open", create=True, return_value=io.BytesIO(b"secret password\n")), \
                patch.object(helper, "LoopbackClient", return_value=client) as factory, \
                patch.dict(os.environ, {}, clear=True), redirect_stdout(output), redirect_stderr(errors):
            self.assertEqual(helper.run(["snapshot", "1234", "secret path"]), 0)
        factory.assert_called_once_with(1234, b"secret password")
        self.assertEqual(json.loads(output.getvalue()), [])
        self.assertNotIn("secret", errors.getvalue())
        client.assert_finished()


if __name__ == "__main__":
    main()
