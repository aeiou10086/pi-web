"""Deterministic training watchdog, Python 3.9+ (requires IANA zone data).

Call evaluate(config, snapshot, state, now) once per poll, in time order, with
UTC epoch seconds. Start with {} per run and reuse the resulting JSON object
with the same queues/groups. The caller owns persistence and enqueueing; commit
both together. Keys identify events within a run, not across independent runs.

Config: timezone, daily_hour (0..23), stale_seconds (>0), lanes (name -> ordered
list of distinct nonnegative table IDs), groups (name -> list of lane names).
Bad configuration or clock raises ValueError. None/bad dashboard means source
unavailable; a missing, malformed or misassigned lane is unavailable in isolation.
Only structured train records are used. No text is forwarded from the snapshot.

Returns a list of {kind, key, [lane], [table], [step]}. Group names use lane.
The first poll establishes the daily baseline, not a backfill. Verified progress
is cumulative, including on the first poll and in a frozen final dashboard.
"""

import re
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


_NAME = re.compile(r"[A-Za-z0-9_-]{1,16}")
_STATUSES = ("running", "starting", "stopped", "paused_before_next", "formal_complete")


def _uint(value):
    # Bound numeric key components and exclude bool (a subclass of int).
    return type(value) is int and 0 <= value < 2**63


def _seconds(value):
    return type(value) in (int, float) and 0 <= value < 253402300800


def _validate(config, now):
    if not isinstance(config, dict) or not _seconds(now):
        raise ValueError("invalid config or epoch")
    hour, timeout = config.get("daily_hour"), config.get("stale_seconds")
    if not _uint(hour) or hour > 23 or not _seconds(timeout) or timeout == 0:
        raise ValueError("invalid daily_hour or stale_seconds")
    zone = config.get("timezone")
    if not isinstance(zone, str):
        raise ValueError("expected an IANA timezone")
    try:
        local = datetime.fromtimestamp(now, ZoneInfo(zone))
    except (ZoneInfoNotFoundError, ValueError, OverflowError, OSError) as exc:
        raise ValueError("invalid timezone or epoch") from exc

    lanes, groups = config.get("lanes"), config.get("groups", {})
    if not isinstance(lanes, dict) or not lanes or not isinstance(groups, dict):
        raise ValueError("expected nonempty lanes and a groups mapping")
    assigned = set()
    for name, ids in lanes.items():
        if not isinstance(name, str) or not _NAME.fullmatch(name):
            raise ValueError("invalid lane name")
        if not isinstance(ids, list) or not ids:
            raise ValueError("expected nonempty queue")
        for table in ids:
            if not _uint(table) or table > 1000000 or table in assigned:
                raise ValueError("invalid or multiply assigned table")
            assigned.add(table)
    for name, members in groups.items():
        if not isinstance(name, str) or not _NAME.fullmatch(name):
            raise ValueError("invalid group name")
        if (not isinstance(members, list) or not members
                or not all(isinstance(m, str) and m in lanes for m in members)
                or len(set(members)) != len(members)):
            raise ValueError("expected distinct configured group members")
    return local, lanes, groups


def _lane_ok(row, ids, now):
    if not isinstance(row, dict) or row.get("phase") != "train":
        return False
    active = row.get("active")
    return (
        row.get("ids") == ids and all(map(_uint, row["ids"]))
        and row.get("status") in _STATUSES
        and "active" in row and (active is None or (_uint(active) and active in ids))
        and all(_seconds(row.get(k)) and row[k] <= now for k in ("started", "time"))
        and _uint(row.get("verified_ckpt")) and _uint(row.get("last_step"))
        and isinstance(row.get("completed"), list)
    )


def _event(kind, lane=None, *, table=None, step=None, suffix=None):
    parts = [kind]
    event = {"kind": kind}
    if lane is not None:
        event["lane"] = lane
        parts.append(lane)
    if table is not None:
        event["table"] = table
        parts.append(str(table))
    if step is not None:
        event["step"] = step
    if suffix is not None:
        parts.append(str(suffix))
    event["key"] = ":".join(parts)
    return event


def _progress(name, ids, row, memory, events):
    done = memory["done"]
    active, step = row["active"], row["verified_ckpt"]
    if (active is not None and 10 <= step <= 500 and step % 10 == 0 and active not in done
            and active not in memory["first"]):
        memory["first"].append(active)
        events.append(_event("first_checkpoint", name, table=active, step=step))

    verified = {
        item["table"] for item in row["completed"]
        if isinstance(item, dict) and _uint(item.get("table"))
        and _uint(item.get("verified_step")) and item["verified_step"] == 500
    }
    for table in ids:  # Queue order; never attribute another lane's completion.
        if table in verified and table not in done:
            done.append(table)
            events.append(_event("table_complete", name, table=table, step=500))
    if len(done) == len(ids):
        events.append(_event("lane_complete", name))


def _episode(memory, kind, lane, events):
    serial = memory.get("serial", 0) + 1
    if not _uint(serial):
        raise ValueError("invalid episode counter")
    memory["serial"] = serial
    events.append(_event(kind, lane, suffix=serial))


def _fresh(memory, stamp, now, timeout, lane, events):
    """One timer per link. A single missing or backdated sample isn't proof."""
    if stamp is not None and now - stamp < timeout:
        memory["stamp"] = stamp
        memory.pop("bad_since", None)
        memory.pop("lost", None)
        return True

    # A previously good heartbeat seen frozen again is evidence dating back
    # to that heartbeat. Otherwise time continuous failure from observation.
    frozen = stamp is not None and stamp == memory.get("stamp")
    since = memory.setdefault("bad_since", stamp if frozen else now)
    if now - since >= timeout and not memory.get("lost"):
        memory["lost"] = True
        kind = "source_lost" if lane is None else "heartbeat_lost"
        _episode(memory, kind, lane, events)
    return False


def _health(name, row, memory, now, timeout, events):
    status = row["status"] if row else None
    if status in ("stopped", "paused_before_next", "formal_complete"):
        # Intentionally idle lanes need not keep sending heartbeats.
        kind = {"stopped": "stopped", "paused_before_next": "paused",
                "formal_complete": "audit_missing"}[status]
        if memory.get("idle") != kind:
            memory["idle"] = kind
            _episode(memory, kind, name, events)
        memory.pop("stamp", None)
        memory.pop("bad_since", None)
        memory.pop("lost", None)
        return
    stamp = max(row["started"], row["time"]) if row else None
    if _fresh(memory, stamp, now, timeout, name, events):
        memory.pop("idle", None)


def evaluate(config, snapshot, state, now):
    """Return only new events and update the caller's JSON state in place."""
    local, lanes, groups = _validate(config, now)
    if not isinstance(state, dict):
        raise ValueError("expected a state dict")
    if state.get("complete"):
        return []
    events = []
    timeout = config["stale_seconds"]
    stamp, rows = None, {}
    if isinstance(snapshot, dict) and isinstance(snapshot.get("lanes"), dict):
        # Compare the unmodified timestamps on the source clock. The local
        # date above still drives the daily report even with SSH clock skew.
        if _seconds(snapshot.get("observed")):
            now = snapshot["observed"]
        rows = snapshot["lanes"]
        t = snapshot.get("dashboard_time")
        if _seconds(t) and t <= now:
            stamp = t

    # Fold durable evidence before testing liveness, even for a final snapshot
    # whose producer has exited. Missing rows cannot undo earlier completions.
    memories = state.setdefault("lanes", {})
    finished, pending = set(), {}
    for name in sorted(lanes):
        ids = lanes[name]
        memory = memories.setdefault(name, {"done": [], "first": []})
        row = rows.get(name)
        if not _lane_ok(row, ids, now):
            row = None
        if len(memory["done"]) < len(ids) and row:
            _progress(name, ids, row, memory, events)
        if len(memory["done"]) == len(ids):
            finished.add(name)
        else:
            pending[name] = row
    reported = state.setdefault("groups", [])
    for group in sorted(groups):
        if group not in reported and finished.issuperset(groups[group]):
            reported.append(group)
            events.append(_event("group_complete", group))
    if not pending:
        state["complete"] = True
        events.append(_event("all_complete"))
        return events

    # Don't fan out a dashboard outage into one alarm per lane.
    dashboard_ok = _fresh(state.setdefault("source", {}), stamp, now, timeout, None, events)
    for name, row in pending.items():
        # A stopped lane is authoritative even when dashboard generation has
        # failed. Don't misreport an SSH outage as dozens of failed observers.
        if dashboard_ok or (row and (now - row["time"] < timeout
                                     or row["status"] in ("stopped", "paused_before_next", "formal_complete"))):
            _health(name, row, memories[name], now, timeout, events)

    today = local.date().isoformat()
    first_poll = "daily" not in state
    previous = state.setdefault("daily", "")
    if local.hour >= config["daily_hour"] and today > previous:
        state["daily"] = today
        if not first_poll:
            events.append(_event("daily", suffix=today))
    return events
