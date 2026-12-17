#!/usr/bin/env python3
"""Snapshot interrupted Pi Web runs and submit guarded resumes after a switch."""

import base64
from contextlib import contextmanager
import http.client
import json
import os
import re
import socket
import sys
from threading import Timer
import time
from urllib.error import HTTPError
from urllib.request import HTTPHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener


RUNNING = "/api/agent/running?forSwitch=1"
CAPABILITY = "switchResumeCandidates"
IO_TIMEOUT = 2.0
READY_TIMEOUT = 5.0
READY_INTERVAL = 0.25
SSE_CONNECT = 0.75
SSE_DRAIN = 0.15
MAX_JSON = 8 * 1024 * 1024
MAX_SSE = 1024 * 1024
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
REQUEST_ERRORS = (OSError, http.client.HTTPException, ValueError, RecursionError)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class LoopbackClient:
    def __init__(self, port, password):
        self.origin = f"http://127.0.0.1:{port}"
        self.authorization = "Basic " + base64.b64encode(b"pi:" + password).decode("ascii")

    @contextmanager
    def open(self, path, *, timeout=IO_TIMEOUT, idle_timeout=None, payload=None):
        # urllib's timeout is per socket operation. Also shut down the socket
        # on a wall-clock deadline so trickled headers/body cannot stall a switch.
        sock = None
        deadline = time.monotonic() + timeout

        def interrupt():
            if sock is not None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

        class Connection(http.client.HTTPConnection):
            def connect(self):
                nonlocal sock
                super().connect()
                sock = self.sock
                if time.monotonic() >= deadline:
                    interrupt()
                    raise TimeoutError

        class Handler(HTTPHandler):
            def http_open(self, req):
                return self.do_open(Connection, req)

        opener = build_opener(ProxyHandler({}), NoRedirect(), Handler())
        headers = {"Authorization": self.authorization}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = Request(self.origin + path, data=body, headers=headers)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        timer = Timer(remaining, interrupt)
        timer.daemon = True
        timer.start()
        try:
            with opener.open(request, timeout=min(remaining, idle_timeout or timeout)) as response:
                yield response
            if time.monotonic() >= deadline:
                raise TimeoutError
        except HTTPError as error:
            error.close()
            raise
        finally:
            timer.cancel()

    def json_response(self, path, *, timeout=IO_TIMEOUT, payload=None):
        with self.open(path, timeout=timeout, payload=payload) as response:
            data = response.read(MAX_JSON + 1)
        if len(data) > MAX_JSON:
            raise ValueError
        result = json.loads(data)
        if not isinstance(result, dict):
            raise ValueError
        return result

    def get(self, path, *, timeout=IO_TIMEOUT):
        return self.json_response(path, timeout=timeout)

    def post(self, path, payload):
        return self.json_response(path, payload=payload)


def valid_id(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def session_id(value):
    # Neither static agent route is a session command endpoint.
    return valid_id(value) and value.lower() not in {"new", "running"}


def excluded_ids(env):
    # The deployment conversation is eligible too. Only explicit opt-outs apply.
    values = re.split(r"[\s,]+", env.get("PIWEB_RESUME_EXCLUDE", ""))
    return {value for value in values if session_id(value)}


def candidates(rows, excluded):
    result = []
    seen = set(excluded)
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            sid, entry = row.get("id"), row.get("userEntryId")
            if session_id(sid) and sid not in seen and valid_id(entry):
                result.append({"id": sid, "userEntryId": entry})
                seen.add(sid)
    return result


def legacy_active(response):
    state = response.get("state")
    if response.get("running") is not True or not isinstance(state, dict):
        return False
    pending = state.get("pendingMessageCount", 0)
    queued = state.get("queuedMessages", {})
    retry = state.get("autoRetry")
    return (
        state.get("isStreaming") is True
        and state.get("isPromptRunning") is True
        and state.get("isCompacting", False) is False
        and state.get("isBashRunning", False) is False
        and (retry is None or retry is False)
        and type(pending) is int and pending == 0
        and isinstance(queued, dict) and all(queue == [] for queue in queued.values())
    )


def latest_user_entry(response):
    context = response.get("context")
    if not isinstance(context, dict):
        return None
    messages, entries = context.get("messages"), context.get("entryIds")
    if not isinstance(messages, list) or not isinstance(entries, list) or len(messages) != len(entries):
        return None
    for message, entry in zip(reversed(messages), reversed(entries)):
        if not isinstance(message, dict) or not isinstance(message.get("role"), str):
            return None
        if message["role"] == "user":
            return entry if valid_id(entry) else None
    return None


def passive_dialog_check(client, sid):
    """Read the connected marker and drain its immediately replayed events."""
    connect_by = time.monotonic() + SSE_CONNECT
    with client.open(f"/api/agent/{sid}/events", timeout=SSE_CONNECT + SSE_DRAIN,
                     idle_timeout=SSE_DRAIN) as response:
        if response.headers.get_content_type() != "text/event-stream":
            return False
        end = None
        buf = bytearray()
        data = []
        received = 0
        while time.monotonic() < (connect_by if end is None else end):
            try:
                chunk = response.read1(16 * 1024)
            except (socket.timeout, TimeoutError):
                # An idle read is expected once the server has replayed the
                # synchronous dialog snapshot. Never accept a partial frame.
                return end is not None and time.monotonic() >= end and not (buf or data)
            if not chunk:
                return False
            received += len(chunk)
            if received > MAX_SSE:
                return False
            buf.extend(chunk)
            while (newline := buf.find(b"\n")) >= 0:
                line = bytes(buf[:newline]).rstrip(b"\r")
                del buf[:newline + 1]
                if line.startswith(b"data:"):
                    data.append(line[5:].removeprefix(b" "))
                if line or not data:
                    continue
                event = json.loads(b"\n".join(data))
                data.clear()
                if not isinstance(event, dict) or not isinstance(event.get("type"), str):
                    return False
                kind = event["type"]
                if kind == "connected":
                    now = time.monotonic()
                    if (end is not None or now >= connect_by or event.get("sessionId", sid) != sid
                            or event.get("isStreaming", True) is not True):
                        return False
                    end = now + SSE_DRAIN
                elif kind == "extension_ui_request" and event.get("method") not in (
                    "notify", "setStatus", "setWidget", "setTitle", "set_editor_text"
                ):
                    # Unknown UI requests also fail closed.
                    return False
                elif kind in {"startup_error", "agent_end", "agent_start", "agent_settled", "prompt_done", "prompt_error"}:
                    return False
        return end is not None and not (buf or data)


def snapshot(client, excluded):
    running = client.get(RUNNING)
    if CAPABILITY in running:
        return candidates(running[CAPABILITY], excluded)

    ids = running.get("runningSessionIds")
    suppressed = running.get("completionNotificationSuppressedSessionIds", [])
    if not isinstance(ids, list) or not isinstance(suppressed, list):
        return []
    omit = excluded | {sid for sid in suppressed if session_id(sid)}
    result = []
    for sid in dict.fromkeys(sid for sid in ids if session_id(sid) and sid not in omit):
        path = f"/api/agent/{sid}"
        try:
            if not legacy_active(client.get(path)):
                continue
            entry = latest_user_entry(client.get(f"/api/sessions/{sid}/context?tail=50&deferMedia=1&deferThinking=1"))
            if entry is not None and passive_dialog_check(client, sid) and legacy_active(client.get(path)):
                result.append({"id": sid, "userEntryId": entry})
        except REQUEST_ERRORS:
            continue
    return result


def guarded_running(response):
    ids = response.get("runningSessionIds")
    if isinstance(response.get(CAPABILITY), list) and isinstance(ids, list) and all(session_id(sid) for sid in ids):
        return set(ids)
    return None


def wait_ready(client):
    deadline = time.monotonic() + READY_TIMEOUT
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            ids = guarded_running(client.get(RUNNING, timeout=min(IO_TIMEOUT, remaining)))
            if ids is not None:
                return ids
        except HTTPError as error:
            if error.code in {401, 403, 429}:
                break
        except REQUEST_ERRORS:
            pass
        time.sleep(max(0, min(READY_INTERVAL, deadline - time.monotonic())))
    return None


def resume(client, rows):
    counts = dict(sent=0, skipped=0, post_non_2xx=0, post_uncertain=0, running=0, not_ready=0)
    if not rows:
        return counts
    running = wait_ready(client)
    for index, row in enumerate(rows):
        if index:
            # Refresh before later candidates: a preceding POST may take time.
            try:
                running = guarded_running(client.get(RUNNING))
            except REQUEST_ERRORS:
                running = None
        if running is None:
            counts["not_ready"] += len(rows) - index
            break
        sid = row["id"]
        if sid in running:
            counts["running"] += 1
            continue
        try:
            result = client.post(f"/api/agent/{sid}", {
                "type": "prompt", "message": "继续", "resumeAfterSwitchFrom": row["userEntryId"],
            })
        except HTTPError as error:
            counts["post_uncertain" if error.code >= 500 else "post_non_2xx"] += 1
        except REQUEST_ERRORS:
            counts["post_uncertain"] += 1
        else:
            data = result.get("data")
            if result.get("success") is not True:
                counts["post_uncertain"] += 1
            elif isinstance(data, dict) and data.get("resumed") is False:
                counts["skipped"] += 1
            else:
                counts["sent"] += 1
    return counts


def run(argv):
    if (len(argv) != 3 or argv[0] not in {"snapshot", "resume"}
            or not re.fullmatch(r"[0-9]{1,5}", argv[1]) or not 1 <= int(argv[1]) <= 65535):
        print("usage: piweb-resume-after-switch.py {snapshot|resume} PORT PW_FILE", file=sys.stderr)
        return 2
    mode, port, pw_file = argv
    try:
        with open(pw_file, "rb") as file:
            password = file.read(8193)
        if not password or len(password) > 8192 or not (password := password.rstrip(b"\r\n")):
            raise ValueError
        password.decode("utf-8")  # Basic auth expects a UTF-8 password.
        client = LoopbackClient(int(port), password)
        excluded = excluded_ids(os.environ)
        if mode == "snapshot":
            try:
                rows = snapshot(client, excluded)
            except REQUEST_ERRORS:
                print("snapshot unavailable=1", file=sys.stderr)
                rows = []
            print(json.dumps(rows))
            print(f"snapshot candidates={len(rows)}", file=sys.stderr)
        else:
            raw = sys.stdin.buffer.read(MAX_JSON + 1)
            if len(raw) > MAX_JSON or not isinstance(rows := json.loads(raw), list):
                raise ValueError
            counts = resume(client, candidates(rows, excluded))
            print("resume " + " ".join(f"{name}={count}" for name, count in counts.items()), file=sys.stderr)
        return 0
    except Exception:
        # Never forward request errors, response bodies, passwords or file paths.
        if mode == "snapshot":
            print("[]")
        print(f"{mode} error=1", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
